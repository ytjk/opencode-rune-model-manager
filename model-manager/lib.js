// Pure helpers for the model-manager plugin. No host services here,
// so this file can also be unit-checked with plain Node.

function normalizeBaseUrl(raw) {
    let url = String(raw || "").trim();
    if (!url) return "";
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    url = url.replace(/\/+$/, "");
    // Accept a full endpoint pasted by mistake.
    url = url.replace(/\/(chat\/completions|responses|models)$/i, "");
    return url;
}

function slugify(text, fallback) {
    const slug = String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
    return slug || fallback || "provider";
}

function hostOf(url) {
    const match = String(url || "").match(/^https?:\/\/([^/:?#]+)/i);
    return match ? match[1] : "";
}

// Latency tiers: label + literal color (status tokens only have
// success/warning/danger, so the middle tiers use hex).
function latencyTier(ms) {
    if (ms == null || !(ms >= 0)) return { label: "未测", color: "#8b8b93" };
    if (ms <= 800) return { label: "快", color: "#22c55e" };
    if (ms <= 2000) return { label: "较快", color: "#a3c614" };
    if (ms <= 5000) return { label: "慢", color: "#eab308" };
    if (ms <= 10000) return { label: "很慢", color: "#f97316" };
    return { label: "极慢", color: "#ef4444" };
}

function formatMs(ms) {
    if (ms == null) return "—";
    return Math.round(ms) + " ms";
}

// OpenAI-compatible GET /models: { data: [{ id, ... }] }.
// Some gateways return a bare array or { models: [...] }.
function parseModels(json) {
    let list = null;
    if (Array.isArray(json)) list = json;
    else if (json && Array.isArray(json.data)) list = json.data;
    else if (json && Array.isArray(json.models)) list = json.models;
    if (!list) return null;
    const seen = {};
    const out = [];
    for (const item of list) {
        const id = typeof item === "string" ? item : item && (item.id || item.name || item.model);
        if (typeof id === "string" && id && !seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    }
    out.sort();
    return out;
}

function errorMessage(res) {
    if (!res) return "无响应";
    if (res.error) return String(res.error);
    const json = res.json;
    if (json && json.error) {
        if (typeof json.error === "string") return json.error;
        if (json.error.message) return String(json.error.message);
    }
    if (json && json.message) return String(json.message);
    const text = String(res.text || "").trim();
    if (text) return text.slice(0, 200);
    return "HTTP " + (res.status || 0);
}

// Smallest possible real request, so latency reflects the model path,
// not generation length. Consumes a few tokens of quota.
function speedTestRequest(provider, model, apiKey) {
    const base = normalizeBaseUrl(provider.baseUrl);
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    if (provider.apiType === "responses") {
        return {
            url: base + "/responses",
            method: "POST",
            headers,
            json: { model, input: "ping", max_output_tokens: 16, store: false },
            timeout: 60,
        };
    }
    return {
        url: base + "/chat/completions",
        method: "POST",
        headers,
        json: {
            model,
            messages: [{ role: "user", content: "ping" }],
            max_tokens: 1,
            stream: false,
        },
        timeout: 60,
    };
}

// Some gateways only serve OpenAI models to the official Codex client
// and 403 everything else. Retry once wearing Codex's identity headers.
const CODEX_VERSION = "0.159.3";
const CODEX_HEADERS = {
    "User-Agent":
        "codex_cli_rs/" + CODEX_VERSION + " (Windows 10.0.26100; x86_64) WindowsTerminal",
    originator: "codex_cli_rs",
    version: CODEX_VERSION,
    "OpenAI-Beta": "responses=experimental",
    Accept: "text/event-stream",
};

function fakeUuid() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
}

const CODEX_DESKTOP_HEADERS = {
    "User-Agent": "codex_app/1.2026.1215 (Windows NT 10.0; Win64; x64)",
    originator: "codex_app",
    "OpenAI-Beta": "responses=experimental",
    Accept: "text/event-stream",
};

const CLAUDE_CODE_HEADERS = {
    "User-Agent": "claude-cli/2.0.0 (external, cli)",
    "x-app": "cli",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219",
};

function codexHeadersFor(profile) {
    if (profile === "desktop" || profile === "codex-desktop") return CODEX_DESKTOP_HEADERS;
    if (profile === "claude-code") return CLAUDE_CODE_HEADERS;
    return CODEX_HEADERS;
}

const CLIENT_PROFILES = [
    { value: "", label: "自动（403 时尝试）" },
    { value: "none", label: "不模拟" },
    { value: "codex-cli", label: "Codex CLI" },
    { value: "codex-desktop", label: "Codex Desktop" },
    { value: "claude-code", label: "Claude Code" },
];

function withCodexIdentity(request, profile) {
    const sessionId = fakeUuid();
    const threadId = fakeUuid();
    const headers = Object.assign({}, request.headers || {}, codexHeadersFor(profile), {
        "session-id": sessionId,
        "thread-id": threadId,
        "x-client-request-id": threadId,
    });
    const next = Object.assign({}, request, { headers });
    if (next.json && next.url && next.url.indexOf("/responses") >= 0) {
        const model = next.json.model;
        if (model) headers["x-codex-routing-hint"] = "model=" + model;
        next.json = {
            model,
            instructions:
                "You are Codex, a coding agent based on GPT-5. You and the user share the same workspace and collaborate to achieve the user's goals.",
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "ping" }],
                },
            ],
            tools: [],
            tool_choice: "auto",
            parallel_tool_calls: false,
            reasoning: { effort: "low", summary: "auto" },
            store: false,
            stream: true,
            include: ["reasoning.encrypted_content"],
            prompt_cache_key: sessionId,
            text: { verbosity: "low" },
        };
    }
    return next;
}

// Some reasoning models reject max_tokens and want max_completion_tokens.
function retryWithCompletionTokens(request, res) {
    if (!res || res.ok || !request.json || request.json.max_tokens == null) return null;
    const message = errorMessage(res).toLowerCase();
    if (message.indexOf("max_tokens") === -1 && message.indexOf("max_completion_tokens") === -1) {
        return null;
    }
    const json = {};
    for (const key of Object.keys(request.json)) json[key] = request.json[key];
    delete json.max_tokens;
    json.max_completion_tokens = 16;
    return {
        url: request.url,
        method: request.method,
        headers: request.headers,
        json,
        timeout: request.timeout,
    };
}

// Bounded-concurrency runner. shouldStop() is checked before each item.
async function runPool(items, concurrency, worker, shouldStop) {
    let index = 0;
    const lanes = Math.max(1, Math.min(concurrency || 1, items.length || 1));
    async function lane() {
        while (index < items.length) {
            if (shouldStop && shouldStop()) return;
            const item = items[index++];
            await worker(item);
        }
    }
    const running = [];
    for (let i = 0; i < lanes; i++) running.push(lane());
    await Promise.all(running);
}

// opencode.json fragment for the enabled providers. apiKeys maps
// provider id -> key; a missing key becomes an {env:...} placeholder.
function buildExportConfig(providers, apiKeys, codexProviders) {
    const provider = {};
    for (const p of providers) {
        if (!p.enabled) continue;
        const models = {};
        for (const model of p.models || []) models[model] = { name: model };
        const key = apiKeys && apiKeys[p.id];
        provider[p.id] = {
            npm: p.apiType === "responses" ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible",
            name: p.name,
            options: Object.assign(
                {
                    baseURL: normalizeBaseUrl(p.baseUrl),
                    apiKey: key || "{env:" + p.id.toUpperCase().replace(/-/g, "_") + "_API_KEY}",
                },
                codexProviders && codexProviders[p.id] ? { headers: codexHeadersFor(codexProviders[p.id]) } : {}
            ),
            models,
        };
    }
    return { $schema: "https://opencode.ai/config.json", provider };
}

// Newer Rune/OpenCode configs use "providers" with package/settings
// instead of "provider" with npm/options. Build that shape too; sync
// picks whichever shape the existing config already uses.
function buildExportConfigV2(providers, apiKeys, codexProviders) {
    const out = {};
    for (const p of providers) {
        if (!p.enabled) continue;
        const models = {};
        for (const model of p.models || []) models[model] = { name: model };
        const key = apiKeys && apiKeys[p.id];
        out[p.id] = {
            name: p.name,
            package:
                p.apiType === "responses"
                    ? "@opencode/ai/providers/openai-compatible/responses"
                    : "@opencode/ai/providers/openai-compatible",
            settings: {
                baseURL: normalizeBaseUrl(p.baseUrl),
                apiKey: key || "{env:" + p.id.toUpperCase().replace(/-/g, "_") + "_API_KEY}",
            },
            models,
        };
        if (codexProviders && codexProviders[p.id]) out[p.id].headers = codexHeadersFor(codexProviders[p.id]);
    }
    return out;
}

// --- sync into opencode.jsonc -------------------------------------------
// The plugin host cannot write the host config, so sync runs a small
// shell/PowerShell helper through the Process service and exchanges the
// file content as base64 to dodge console encodings.

// Strip // and /* */ comments and trailing commas, respecting strings.
function parseJsonc(text) {
    const src = String(text || "");
    let out = "";
    let inString = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        const next = src[i + 1] || "";
        if (inString) {
            out += ch;
            if (ch === "\\") {
                out += next;
                i++;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
        } else if (ch === "/" && next === "/") {
            while (i < src.length && src[i] !== "\n") i++;
            out += "\n";
        } else if (ch === "/" && next === "*") {
            i += 2;
            while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
            i++;
        } else {
            out += ch;
        }
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// Merge the export fragment's providers into an existing config object.
// A provider id that already exists is merged, not replaced: its other
// fields and per-model metadata (context limits etc.) survive, models
// are unioned, and only baseURL/apiKey/npm/name are updated. Providers
// not in the fragment and everything else in the config stay as-is.
function mergeProviderConfig(existing, fragment, v2Providers) {
    const config = existing && typeof existing === "object" ? existing : {};
    if (!config.$schema) config.$schema = "https://opencode.ai/config.json";
    if (config.providers && typeof config.providers === "object" && v2Providers) {
        for (const id of Object.keys(v2Providers)) {
            const incoming = v2Providers[id];
            const current = config.providers[id];
            if (!current || typeof current !== "object") {
                config.providers[id] = incoming;
                continue;
            }
            const models = Object.assign({}, current.models || {});
            for (const modelId of Object.keys(incoming.models || {})) {
                models[modelId] = Object.assign({}, models[modelId] || {}, {
                    name: incoming.models[modelId].name,
                });
            }
            config.providers[id] = Object.assign({}, current, {
                name: incoming.name || current.name,
                package: incoming.package || current.package,
                settings: Object.assign({}, current.settings || {}, incoming.settings || {}),
                headers: Object.assign({}, current.headers || {}, incoming.headers || {}),
                models,
            });
            if (!Object.keys(config.providers[id].headers).length) {
                delete config.providers[id].headers;
            }
        }
        return config;
    }
    if (!config.provider || typeof config.provider !== "object") config.provider = {};
    for (const id of Object.keys(fragment.provider || {})) {
        const incoming = fragment.provider[id];
        const current = config.provider[id];
        if (!current || typeof current !== "object") {
            config.provider[id] = incoming;
            continue;
        }
        const models = Object.assign({}, current.models || {});
        for (const modelId of Object.keys(incoming.models || {})) {
            if (!models[modelId]) models[modelId] = incoming.models[modelId];
        }
        config.provider[id] = Object.assign({}, current, {
            npm: incoming.npm || current.npm,
            name: incoming.name || current.name,
            options: Object.assign({}, current.options || {}, incoming.options || {}),
            models,
        });
    }
    return config;
}

// Built-in providers are never synced as definitions, but a proxy can
// be attached to their config entry (settings.proxy / options.proxy)
// so region-restricted built-in models route through it. Only the
// proxy field is touched; the built-in definition stays intact.
function applyBuiltinProxy(config, proxyMap) {
    const ids = Object.keys(proxyMap || {});
    if (!ids.length) return config;
    const v2 = config.providers && typeof config.providers === "object";
    const rootKey = v2 ? "providers" : "provider";
    if (!config[rootKey] || typeof config[rootKey] !== "object") config[rootKey] = {};
    for (const id of ids) {
        const current =
            config[rootKey][id] && typeof config[rootKey][id] === "object"
                ? config[rootKey][id]
                : {};
        if (v2) {
            current.settings = Object.assign({}, current.settings || {}, {
                proxy: proxyMap[id],
            });
        } else {
            current.options = Object.assign({}, current.options || {}, {
                proxy: proxyMap[id],
            });
        }
        config[rootKey][id] = current;
    }
    return config;
}

// settings.proxy / options.proxy is not a valid provider option in
// opencode (it breaks the model with "cannot be represented by
// openai-responses"), so strip any we wrote in earlier versions.
function stripProxySettings(config) {
    for (const rootKey of ["providers", "provider"]) {
        const root = config[rootKey];
        if (!root || typeof root !== "object") continue;
        for (const id of Object.keys(root)) {
            const entry = root[id];
            if (!entry || typeof entry !== "object") continue;
            if (entry.settings) delete entry.settings.proxy;
            if (entry.options) delete entry.options.proxy;
        }
    }
    return config;
}

// Remove per-model body/capabilities blocks from the config on sync
// (user asked to drop them; reasoning effort UI goes with it).
function stripModelBodyCapabilities(config) {
    for (const rootKey of ["providers", "provider"]) {
        const root = config[rootKey];
        if (!root || typeof root !== "object") continue;
        for (const id of Object.keys(root)) {
            const models = root[id] && root[id].models;
            if (!models || typeof models !== "object") continue;
            for (const modelId of Object.keys(models)) {
                if (models[modelId] && typeof models[modelId] === "object") {
                    delete models[modelId].body;
                    delete models[modelId].capabilities;
                }
            }
        }
    }
    return config;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(text) {
    const bytes = [];
    for (const ch of String(text)) {
        const cp = ch.codePointAt(0);
        if (cp < 0x80) bytes.push(cp);
        else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        else if (cp < 0x10000)
            bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        else
            bytes.push(
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f),
                0x80 | (cp & 0x3f)
            );
    }
    return bytes;
}

function base64EncodeUtf8(text) {
    const bytes = utf8Bytes(text);
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = bytes[i + 1];
        const c = bytes[i + 2];
        out += B64[a >> 2];
        out += B64[((a & 3) << 4) | ((b || 0) >> 4)];
        out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c || 0) >> 6)];
        out += c === undefined ? "=" : B64[c & 63];
    }
    return out;
}

function base64DecodeUtf8(b64) {
    const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
    const bytes = [];
    for (let i = 0; i < clean.length; i += 4) {
        const a = B64.indexOf(clean[i]);
        const b = B64.indexOf(clean[i + 1]);
        const c = clean[i + 2] === "=" ? -1 : B64.indexOf(clean[i + 2]);
        const d = clean[i + 3] === "=" ? -1 : B64.indexOf(clean[i + 3]);
        bytes.push((a << 2) | (b >> 4));
        if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));
        if (d >= 0) bytes.push(((c & 3) << 6) | d);
    }
    let out = "";
    for (let i = 0; i < bytes.length; ) {
        const a = bytes[i++];
        if (a < 0x80) out += String.fromCodePoint(a);
        else if (a < 0xe0) out += String.fromCodePoint(((a & 0x1f) << 6) | (bytes[i++] & 0x3f));
        else if (a < 0xf0)
            out += String.fromCodePoint(
                ((a & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
            );
        else
            out += String.fromCodePoint(
                ((a & 0x07) << 18) |
                    ((bytes[i++] & 0x3f) << 12) |
                    ((bytes[i++] & 0x3f) << 6) |
                    (bytes[i++] & 0x3f)
            );
    }
    return out;
}

// Apply per-model disables for built-in providers into a config object:
// disabledMap keys are "<providerId>/<modelId>". Sets models.<id>.disabled
// for listed models and clears it for other models of the same providers,
// so re-enabling in the plugin restores them on the next sync. Only the
// disabled flag is touched; built-in metadata is not overridden.
function applyDisabledModels(config, disabledMap, providerIds) {
    const rootKey =
        config.providers && typeof config.providers === "object" ? "providers" : "provider";
    if (!config[rootKey] || typeof config[rootKey] !== "object") config[rootKey] = {};
    const root = config[rootKey];
    const wanted = {};
    for (const key of Object.keys(disabledMap || {})) {
        if (!disabledMap[key]) continue;
        const slash = key.indexOf("/");
        if (slash < 0) continue;
        const providerId = key.slice(0, slash);
        const modelId = key.slice(slash + 1);
        if (!wanted[providerId]) wanted[providerId] = {};
        wanted[providerId][modelId] = true;
    }
    for (const providerId of providerIds || []) {
        const disable = wanted[providerId] || {};
        const entry = root[providerId];
        if (!entry && !Object.keys(disable).length) continue;
        const providerEntry = entry && typeof entry === "object" ? entry : {};
        if (!providerEntry.models || typeof providerEntry.models !== "object") providerEntry.models = {};
        for (const modelId of Object.keys(providerEntry.models)) {
            const modelEntry = providerEntry.models[modelId];
            if (modelEntry && typeof modelEntry === "object" && modelEntry.disabled && !disable[modelId]) {
                delete modelEntry.disabled;
            }
        }
        for (const modelId of Object.keys(disable)) {
            const modelEntry =
                providerEntry.models[modelId] && typeof providerEntry.models[modelId] === "object"
                    ? providerEntry.models[modelId]
                    : {};
            modelEntry.disabled = true;
            providerEntry.models[modelId] = modelEntry;
        }
        root[providerId] = providerEntry;
    }
    return config;
}

// Apply whole-provider disables into config.disabled_providers.
// disabledMap: { providerId: true }; managedIds are the built-in
// providers present in the plugin, so un-disabling one removes it from
// the list while entries the plugin does not manage are preserved.
function applyDisabledProviders(config, disabledMap, managedIds) {
    const managed = {};
    for (const id of managedIds || []) managed[id] = true;
    const current = Array.isArray(config.disabled_providers) ? config.disabled_providers : [];
    const next = current.filter((id) => !managed[id]);
    for (const id of Object.keys(disabledMap || {})) {
        if (disabledMap[id] && next.indexOf(id) < 0) next.push(id);
    }
    if (next.length) config.disabled_providers = next;
    else delete config.disabled_providers;
    return config;
}

// Provider ids OpenCode ships built in. Writing one of these into
// opencode.jsonc overrides the built-in definition and loses its
// per-model metadata, so sync skips them; they stay testable here.
const BUILTIN_PROVIDER_IDS = [
    "nvidia",
    "openai",
    "anthropic",
    "google",
    "openrouter",
    "deepseek",
    "groq",
    "togetherai",
    "mistral",
    "xai",
    "cerebras",
    "fireworks",
    "azure",
    "amazon-bedrock",
    "google-vertex",
    "github-copilot",
    "opencode",
];

const BUILTIN_BASE_URLS = {
    nvidia: "https://integrate.api.nvidia.com/v1",
    openai: "https://api.openai.com/v1",
    openrouter: "https://openrouter.ai/api/v1",
    deepseek: "https://api.deepseek.com/v1",
    groq: "https://api.groq.com/openai/v1",
    togetherai: "https://api.together.xyz/v1",
    mistral: "https://api.mistral.ai/v1",
    xai: "https://api.x.ai/v1",
    cerebras: "https://api.cerebras.ai/v1",
    fireworks: "https://api.fireworks.ai/inference/v1",
    opencode: "https://opencode.ai/zen/v1",
    "github-copilot": "https://api.githubcopilot.com",
};

function builtinBaseUrl(providerId) {
    return BUILTIN_BASE_URLS[providerId] || "";
}

function isBuiltinProvider(provider) {
    if (!provider) return false;
    return (
        BUILTIN_PROVIDER_IDS.indexOf(provider.id) >= 0 ||
        BUILTIN_PROVIDER_IDS.indexOf(slugify(provider.name)) >= 0
    );
}

// Presets matching common OpenAI-compatible gateways. No keys included.
const PRESETS = [
    { name: "NVIDIA", baseUrl: "https://integrate.api.nvidia.com/v1", apiType: "chat" },
    { name: "chatanywhere.tech", baseUrl: "https://api.chatanywhere.tech/v1", apiType: "chat" },
    { name: "blockrun.ai", baseUrl: "https://blockrun.ai/api/v1", apiType: "chat" },
    { name: "kilo.ai", baseUrl: "https://ai-gateway.kilo.ai/api/v1", apiType: "chat", keyOptional: true },
    { name: "openminds.one", baseUrl: "https://openminds.one/v1", apiType: "responses" },
    { name: "sub.omniai.cc", baseUrl: "https://sub.omniai.cc/v1", apiType: "responses" },
    { name: "orcarouter.ai", baseUrl: "https://api.orcarouter.ai/v1", apiType: "chat" },
    { name: "yifu.yifuuu.com", baseUrl: "https://yifu.yifuuu.com/v1", apiType: "chat" },
    { name: "中国电信星辰语义大模型", baseUrl: "https://api-maas.teleai.com.cn/v1", apiType: "chat" },
    { name: "书生·端砚 Intern InkStone", baseUrl: "https://discovery-api.intern-ai.org.cn/v1", apiType: "chat" },
];

module.exports = {
    normalizeBaseUrl,
    slugify,
    hostOf,
    latencyTier,
    formatMs,
    parseModels,
    errorMessage,
    speedTestRequest,
    retryWithCompletionTokens,
    withCodexIdentity,
    CODEX_HEADERS,
    codexHeadersFor,
    CLIENT_PROFILES,
    runPool,
    buildExportConfig,
    buildExportConfigV2,
    parseJsonc,
    mergeProviderConfig,
    applyBuiltinProxy,
    stripProxySettings,
    stripModelBodyCapabilities,
    applyDisabledModels,
    applyDisabledProviders,
    base64EncodeUtf8,
    base64DecodeUtf8,
    BUILTIN_PROVIDER_IDS,
    isBuiltinProvider,
    builtinBaseUrl,
    PRESETS,
};
