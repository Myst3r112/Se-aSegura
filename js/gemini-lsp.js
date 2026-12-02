/**
 * SeñaSegura · Capa Híbrida Opcional Gemini LSP (gemini-3.8-flash)
 * Refina oraciones de Lengua de Señas Peruana (LSP, Ley N.° 29535) únicamente a partir de
 * glosas y letras detectadas localmente mediante Cloudflare Worker proxy (texto puro, Ley N.° 29733).
 */
(function () {
  'use strict';

  const DEFAULT_MODEL = 'gemini-3.8-flash';
  const DEFAULT_PROXY_URL = 'https://senasegura-gemini-lsp.jhostynvilchez2606.workers.dev';
  const DEFAULT_TIMEOUT_MS = 4500;
  const MAX_OUTPUT_CHARS = 240;

  let lastCache = { signature: '', result: null };
  let consecutiveFailures = 0;
  let circuitOpenUntil = 0;
  let lastRemoteAt = 0;

  function isValidHttpUrl(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch (_) {
      return false;
    }
  }

  function isConfiguredProxyUrl(value) {
    return isValidHttpUrl(value) && !/REEMPLAZA-CON-TU-WORKER/i.test(value);
  }

  function getConfig() {
    const windowProxy =
      typeof window.SENASEGURA_GEMINI_PROXY_URL === 'string' ? window.SENASEGURA_GEMINI_PROXY_URL.trim() : '';
    if (isConfiguredProxyUrl(windowProxy)) {
      return Object.freeze({
        active: true,
        mode: 'proxy',
        source: 'window',
        proxyUrl: windowProxy,
        model: DEFAULT_MODEL
      });
    }

    const defaultProxy = typeof DEFAULT_PROXY_URL === 'string' ? DEFAULT_PROXY_URL.trim() : '';
    if (isConfiguredProxyUrl(defaultProxy)) {
      return Object.freeze({
        active: true,
        mode: 'proxy',
        source: 'default',
        proxyUrl: defaultProxy,
        model: DEFAULT_MODEL
      });
    }

    return Object.freeze({
      active: false,
      mode: 'none',
      source: 'none',
      proxyUrl: '',
      model: DEFAULT_MODEL
    });
  }

  function isConfigured() {
    return Boolean(getConfig().active);
  }

  function purgeSession() {
    lastCache = { signature: '', result: null };
    consecutiveFailures = 0;
    circuitOpenUntil = 0;
    lastRemoteAt = 0;
    return getConfig();
  }

  /** Garantiza envío estricto de texto (tokens + contexto), bloqueando cualquier dato biométrico o visual. */
  function sanitizeTokens(tokens) {
    if (!Array.isArray(tokens)) return [];
    const out = [];
    for (let i = 0; i < Math.min(tokens.length, 48); i += 1) {
      const tok = tokens[i];
      if (!tok || typeof tok !== 'object') continue;
      const kind = tok.kind === 'letter' || tok.kind === 'space' ? tok.kind : 'word';
      const text = String(tok.text || '').slice(0, 64);
      const item = { kind, text };
      if (Array.isArray(tok.alts) && tok.alts.length > 0) {
        item.alts = tok.alts
          .slice(0, 3)
          .filter((a) => a && typeof a.label === 'string' && a.label.trim())
          .map((a) => ({
            label: a.label.trim().slice(0, 32),
            score: Number.isFinite(a.score) ? Number(a.score.toFixed(3)) : undefined
          }));
      }
      out.push(item);
    }
    return out;
  }

  const BOILERPLATE_PHRASES = [
    'necesito comunicarme en lengua de senas',
    'lengua de senas peruana',
    'lenguaje de senas',
    'necesito atencion',
    'atencion en lengua de senas',
    'atencion en lenguaje de senas',
    'como modelo de lenguaje',
    'no puedo interpretar',
    'lo siento, no entiendo',
    'hola, en que puedo ayudarte'
  ];

  function normalizeForGuardrail(text) {
    return String(text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function validateRefinedOutput(rawText, candidateText, tokens) {
    const rawStr = String(rawText || '').trim();
    const candStr = typeof candidateText === 'string' ? candidateText.trim() : '';
    const rawNorm = normalizeForGuardrail(rawStr);
    const candNorm = normalizeForGuardrail(candStr);

    if (!candStr || candNorm.length < 2) {
      return { valid: false, reason: 'empty' };
    }

    for (let i = 0; i < BOILERPLATE_PHRASES.length; i += 1) {
      const phrase = BOILERPLATE_PHRASES[i];
      if (candNorm.includes(phrase) && !rawNorm.includes(phrase)) {
        return { valid: false, reason: 'boilerplate' };
      }
    }

    const safeTokenList = Array.isArray(tokens) ? tokens : [];
    const spelledSequences = [];
    let currentSeq = '';
    for (let i = 0; i < safeTokenList.length; i += 1) {
      const tok = safeTokenList[i];
      if (tok && tok.kind === 'letter' && tok.text) {
        currentSeq += String(tok.text);
      } else {
        if (currentSeq.length >= 2) spelledSequences.push(currentSeq);
        currentSeq = '';
      }
    }
    if (currentSeq.length >= 2) spelledSequences.push(currentSeq);

    if (spelledSequences.length > 0) {
      const candCompact = candNorm.replace(/[^a-z0-9ñ]/g, '');
      const candWords = candNorm.split(/\s+/);
      for (let i = 0; i < spelledSequences.length; i += 1) {
        const seqNorm = normalizeForGuardrail(spelledSequences[i]).replace(/[^a-z0-9ñ]/g, '');
        if (!seqNorm) continue;
        const inCompact = candCompact.includes(seqNorm);
        const inWords = candWords.some((w) => w.replace(/[^a-z0-9ñ]/g, '') === seqNorm);
        if (!inCompact && !inWords) {
          return { valid: false, reason: 'spelled_entity_lost' };
        }
      }
    }

    if (candStr.length > Math.max(rawStr.length * 2.4 + 35, 95)) {
      return { valid: false, reason: 'length_inflation' };
    }

    const glossWords = [];
    for (let i = 0; i < safeTokenList.length; i += 1) {
      const tok = safeTokenList[i];
      if (!tok || tok.kind !== 'word' || !tok.text) continue;
      const parts = normalizeForGuardrail(tok.text).split(/\s+/);
      for (let j = 0; j < parts.length; j += 1) {
        const cleanWord = parts[j].replace(/[^a-z0-9ñ]/g, '');
        if (cleanWord.length >= 3) glossWords.push(cleanWord);
      }
    }

    if (glossWords.length > 0) {
      const hasAnchor = glossWords.some((w) => {
        const root = w.length >= 4 ? w.slice(0, 4) : w;
        return candNorm.includes(w) || candNorm.includes(root);
      });
      if (!hasAnchor) {
        return { valid: false, reason: 'ungrounded' };
      }
    }

    return { valid: true, text: candStr };
  }

  function cleanModelOutput(text) {
    if (typeof text !== 'string') return '';
    const cleaned = text
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[«"'“”]+|[»"'“”]+$/g, '')
      .trim();
    if (!cleaned) return '';
    return cleaned.slice(0, MAX_OUTPUT_CHARS);
  }

  async function refineLspSentence({ tokens = [], rawText = '', sector = '', procedure = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const fallback = String(rawText || '').trim();
    if (!Array.isArray(tokens) || !tokens.some((t) => t && t.kind === 'word')) {
      return { text: fallback, corrected: false, source: 'literal_spelling', refined: false };
    }
    const cfg = getConfig();
    if (!fallback || !cfg.active || window.location.protocol === 'file:' || navigator.onLine === false) {
      return { text: fallback, corrected: false, source: 'local' };
    }
    if (Date.now() < circuitOpenUntil) return { text: fallback, corrected: false, source: 'local' };

    const safeTokens = sanitizeTokens(tokens);
    const cleanSector = String(sector || '').slice(0, 80);
    const cleanProcedure = String(procedure || '').slice(0, 120);
    const signature = JSON.stringify({ tokens: safeTokens, rawText: fallback, sector: cleanSector, procedure: cleanProcedure });

    if (lastCache.signature === signature && lastCache.result) {
      return { ...lastCache.result };
    }

    const cooldown = 600 - (Date.now() - lastRemoteAt);
    if (cooldown > 0) await new Promise((resolve) => setTimeout(resolve, cooldown));
    if (Date.now() < circuitOpenUntil) return { text: fallback, corrected: false, source: 'local' };
    lastRemoteAt = Date.now();

    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), ms) : null;

    try {
      const res = await fetch(cfg.proxyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          tokens: safeTokens,
          rawText: fallback,
          sector: cleanSector,
          procedure: cleanProcedure
        }),
        signal: controller ? controller.signal : undefined
      });

      if (!res.ok) {
        if (res.status === 429) circuitOpenUntil = Date.now() + 45000;
        else if (++consecutiveFailures >= 2) circuitOpenUntil = Date.now() + 45000;
        console.warn('[SeñaSegura · Refinador LSP] Fallback local:', `HTTP ${res.status}`);
        return { text: fallback, corrected: false, source: 'local' };
      }

      const json = await res.json();
      const candidateText = json && typeof json.text === 'string' ? json.text : '';
      const cleaned = cleanModelOutput(candidateText);
      if (!cleaned) {
        if (++consecutiveFailures >= 2) circuitOpenUntil = Date.now() + 45000;
        console.warn('[SeñaSegura · Refinador LSP] Fallback local:', 'respuesta JSON sin texto válido');
        return { text: fallback, corrected: false, source: 'local' };
      }

      const check = validateRefinedOutput(fallback, cleaned, safeTokens);
      if (!check.valid) {
        console.info('[SeñaSegura · Gemini LSP] Salida descartada por guardrail:', check.reason);
        return { text: fallback, corrected: false, source: 'fallback_guardrail', refined: false };
      }

      const resolved = {
        text: check.text,
        corrected: check.text !== fallback,
        refined: true,
        source: json.model || json.provider || 'lsp-worker'
      };
      consecutiveFailures = 0;
      lastCache = { signature, result: resolved };
      console.info('[SeñaSegura · Refinador LSP]', { provider: json.provider, model: json.model });
      return { ...resolved };
    } catch (err) {
      if (++consecutiveFailures >= 2) circuitOpenUntil = Date.now() + 45000;
      const reason = err && err.name === 'AbortError'
        ? 'timeout'
        : (err && err.message ? err.message : String(err));
      console.warn('[SeñaSegura · Refinador LSP] Fallback local:', reason);
      return { text: fallback, corrected: false, source: 'local' };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  document.addEventListener('senasegura:purge', purgeSession);

  window.SenaSeguraGemini = Object.freeze({
    DEFAULT_MODEL,
    DEFAULT_PROXY_URL,
    getConfig,
    isConfigured,
    purgeSession,
    validateRefinedOutput,
    refineLspSentence
  });
})();
