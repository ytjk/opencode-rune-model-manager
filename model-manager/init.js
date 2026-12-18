// 模型管理 (model-manager): manage OpenAI-compatible providers, fetch
// their model lists, and speed-test models singly or in batch with
// latency shown in color. Pure Tier 1 Psychoscript JS: the same folder
// runs on Windows, Linux and macOS. API keys live in the OS keyring
// through the Secrets service (Windows Credential Manager / Linux
// Secret Service / macOS Keychain), never in plugin data.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const lib = require("./lib");

const MAX_ROWS = 200;
const VERSION = "1.0.35";

module.exports = plugin.defineWindow((ctx) => {
    const Http = ctx.GetService("Http");
    const Store = ctx.GetService("Store");
    const Secrets = ctx.GetService("Secrets");
    const Toast = ctx.GetService("Toast");
    const Dialog = ctx.GetService("Dialog");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");
    const Models = ctx.GetService("Models");
    const Process = ctx.GetService("Process");
    const App = ctx.GetService("App");

    const providersStore = Store.Value("providers", []);
    const resultsStore = Store.Value("results", {});
    const prefsStore = Store.Value("prefs", { concurrency: 4, sortByLatency: true });

    const changed = ctx.CreateSignal();
    const nameEditor = ctx.CreateEditor("");
    const urlEditor = ctx.CreateEditor("");
    const keyEditor = ctx.CreateEditor("");
    const proxyEditor = ctx.CreateEditor("");
    const searchEditor = ctx.CreateEditor("");
    const importEditor = ctx.CreateEditor("");

    let editing = null; // null | { id: string | null }
    let formApiType = "chat";
    let formClientProfile = "";
    let formKeyOptional = false;
    let formClearKey = false;
    let showImport = false;
    let showUpdate = false;
    const repoEditor = ctx.CreateEditor("");
    let expandedId = null;
    const fetching = {};
    const testing = {};
    let batch = null; // { label, total, done, cancel }

    function fire() {
        changed.Fire();
    }

    function providers() {
        const list = providersStore.Get();
        if (!Array.isArray(list)) return [];
        let changed = false;
        for (const p of list) {
            if (!p.baseUrl) {
                const known = lib.builtinBaseUrl(p.id);
                if (known) {
                    p.baseUrl = known;
                    if (p.id === "opencode") p.keyOptional = true;
                    changed = true;
                }
            }
        }
        if (changed) providersStore.Set(list);
        return list;
    }

    function saveProviders(list) {
        providersStore.Set(list);
        fire();
    }

    function results() {
        return resultsStore.Get() || {};
    }

    function resultKey(providerId, model) {
        return providerId + "\n" + model;
    }

    function prefs() {
        return prefsStore.Get() || { concurrency: 4, sortByLatency: true };
    }

    // Models of built-in providers the user hid: { "<providerId>/<model>": true }.
    // Written to opencode.jsonc as models.<id>.disabled on sync.
    function disabledModels() {
        return prefs().disabledModels || {};
    }

    function isModelDisabled(provider, model) {
        return !!disabledModels()[provider.id + "/" + model];
    }

    // Built-in providers disabled wholesale: { providerId: true }.
    // Written to opencode.jsonc as disabled_providers on sync.
    function disabledProviders() {
        return prefs().disabledProviders || {};
    }

    function toggleProviderDisabled(provider) {
        const next = Object.assign({}, prefs());
        const map = Object.assign({}, next.disabledProviders || {});
        if (map[provider.id]) delete map[provider.id];
        else map[provider.id] = true;
        next.disabledProviders = map;
        prefsStore.Set(next);
        fire();
        Toast.Info(
            map[provider.id]
                ? "已标记禁用供应商：" + provider.name
                : "已取消禁用供应商：" + provider.name,
            "点「同步到 opencode」并重启 Rune 后生效。"
        );
    }

    function toggleModelDisabled(provider, model) {
        const next = Object.assign({}, prefs());
        const map = Object.assign({}, next.disabledModels || {});
        const key = provider.id + "/" + model;
        if (map[key]) delete map[key];
        else map[key] = true;
        next.disabledModels = map;
        prefsStore.Set(next);
        fire();
        Toast.Info(
            map[key] ? "已标记禁用：" + model : "已取消禁用：" + model,
            "点「同步到 opencode」并重启 Rune 后生效。"
        );
    }

    function secretKey(providerId) {
        return "provider." + providerId + ".key";
    }

    async function getApiKey(provider) {
        if (!provider.hasKey) return "";
        const key = await Secrets.GetAsync(secretKey(provider.id));
        return key || "";
    }

    function uniqueId(base, list, keepId) {
        let id = base;
        let n = 2;
        while (list.some((p) => p.id === id && p.id !== keepId)) {
            id = base + "-" + n++;
        }
        return id;
    }

    // Reflect measured latency into Rune's own model picker when a
    // catalog model matches a managed provider id / name.
    function publishBadges() {
        try {
            const catalog = Models.List() || [];
            const all = results();
            const badges = [];
            for (const entry of catalog) {
                const provider = providers().find(
                    (p) => p.id === entry.providerId || p.name === entry.providerName
                );
                if (!provider) continue;
                const result = all[resultKey(provider.id, entry.modelId)];
                if (!result) continue;
                badges.push({
                    providerId: entry.providerId,
                    modelId: entry.modelId,
                    label: result.ok ? lib.formatMs(result.ms) : "测速失败",
                    critical: !result.ok,
                });
            }
            Models.SetBadges(badges);
        } catch (e) {
            // Catalog badges are a bonus; never break the manager.
        }
    }

    // Http.FetchAsync has no proxy option, so proxied requests go
    // through curl (bundled with Windows 10+, Linux and macOS).
    async function fetchVia(provider, request) {
        const proxy = provider && provider.proxy ? String(provider.proxy).trim() : "";
        if (!proxy) return Http.FetchAsync(request);
        const args = [
            "-sS",
            "-m",
            String(request.timeout || 60),
            "-x",
            proxy,
            "-w",
            "\n__STATUS__%{http_code}",
            "-X",
            request.method || "GET",
        ];
        const headers = Object.assign({}, request.headers || {});
        let body = null;
        if (request.json !== undefined) {
            body = JSON.stringify(request.json);
            if (!headers["Content-Type"]) headers["Content-Type"] = "application/json";
        } else if (request.body) {
            body = request.body;
        }
        for (const name of Object.keys(headers)) args.push("-H", name + ": " + headers[name]);
        if (body != null) args.push("--data-binary", "@-");
        args.push(request.url);
        const out = await Process.RunAsync({
            program: "curl",
            args,
            stdin: body == null ? undefined : body,
            timeout: (request.timeout || 60) + 10,
        });
        const stdout = String(out.stdout || "");
        const marker = stdout.lastIndexOf("__STATUS__");
        const status = marker >= 0 ? parseInt(stdout.slice(marker + 10), 10) || 0 : 0;
        const text = marker >= 0 ? stdout.slice(0, marker).replace(/\n$/, "") : stdout;
        let json;
        try {
            json = JSON.parse(text);
        } catch (e) {
            json = undefined;
        }
        return {
            ok: status >= 200 && status < 300,
            status,
            text,
            json,
            error: status ? undefined : out.stderr || out.error || "curl 失败",
        };
    }

    async function fetchModels(provider) {
        if (!lib.normalizeBaseUrl(provider.baseUrl)) {
            Toast.Info(
                provider.name + " 没有接口地址",
                "这类自带供应商的模型列表来自 opencode 目录，点「从 opencode 获取」刷新即可。"
            );
            return;
        }
        if (fetching[provider.id]) return;
        fetching[provider.id] = true;
        fire();
        try {
            const apiKey = await getApiKey(provider);
            const headers = {};
            if (apiKey) headers.Authorization = "Bearer " + apiKey;
            const res = await fetchVia(provider, {
                url: lib.normalizeBaseUrl(provider.baseUrl) + "/models",
                method: "GET",
                headers,
                timeout: 30,
            });
            const list = providers().slice();
            const target = list.find((p) => p.id === provider.id);
            if (!target) return;
            if (!res.ok) {
                target.fetchError = lib.errorMessage(res);
                saveProviders(list);
                Toast.Error("获取模型失败：" + provider.name, target.fetchError);
                return;
            }
            const models = lib.parseModels(res.json);
            if (!models) {
                target.fetchError = "响应里没有模型列表（期望 { data: [{ id }] }）";
                saveProviders(list);
                Toast.Error("获取模型失败：" + provider.name, target.fetchError);
                return;
            }
            target.models = models;
            target.fetchedAt = Date.now();
            target.fetchError = null;
            expandedId = provider.id;
            saveProviders(list);
            Toast.Success(provider.name + "：获取到 " + models.length + " 个模型");
        } catch (e) {
            Toast.Error("获取模型失败：" + provider.name, String(e && e.message ? e.message : e));
        } finally {
            delete fetching[provider.id];
            fire();
        }
    }

    async function testOne(provider, model) {
        if (!lib.normalizeBaseUrl(provider.baseUrl)) {
            Toast.Info(provider.name + " 没有接口地址，无法测速", "在「编辑」里填上 OpenAI 兼容接口地址后可测速。");
            return null;
        }
        const key = resultKey(provider.id, model);
        if (testing[key]) return null;
        testing[key] = true;
        fire();
        const started = Date.now();
        let record;
        try {
            const apiKey = await getApiKey(provider);
            let request = lib.speedTestRequest(provider, model, apiKey);
            const codexProviders = prefs().codexProviders || {};
            const modelProfile = (prefs().modelProfiles || {})[key];
            const chosenProfile =
                modelProfile && modelProfile !== "inherit"
                    ? modelProfile
                    : provider.clientProfile ||
                      (codexProviders[provider.id] === true
                          ? "codex-cli"
                          : codexProviders[provider.id]);
            if (chosenProfile && chosenProfile !== "none") {
                request = lib.withCodexIdentity(request, chosenProfile);
            }
            const streamProviders = prefs().streamProviders || {};
            if (streamProviders[provider.id] && request.json) {
                request = Object.assign({}, request, {
                    json: Object.assign({}, request.json, { stream: true }),
                });
            }
            let res = await fetchVia(provider, request);
            const retry = lib.retryWithCompletionTokens(request, res);
            if (retry) {
                request = retry;
                res = await fetchVia(provider, request);
            }
            if (!res.ok && (res.status === 404 || res.status === 400)) {
                // Wrong wire API: some gateways are Responses-only (or
                // Chat-only). Retry with the other one and remember it.
                const message = lib.errorMessage(res);
                const wantsResponses =
                    provider.apiType !== "responses" && /responses/i.test(message);
                const wantsChat =
                    provider.apiType === "responses" && /chat completions/i.test(message);
                if (wantsResponses || wantsChat) {
                    const flipped = Object.assign({}, provider, {
                        apiType: wantsResponses ? "responses" : "chat",
                    });
                    let flippedRequest = lib.speedTestRequest(flipped, model, apiKey);
                    if (chosenProfile && chosenProfile !== "none") {
                        flippedRequest = lib.withCodexIdentity(flippedRequest, chosenProfile);
                    }
                    const flippedRes = await fetchVia(provider, flippedRequest);
                    if (flippedRes.ok) {
                        const list = providers().slice();
                        const target = list.find((p) => p.id === provider.id);
                        if (target) {
                            target.apiType = flipped.apiType;
                            saveProviders(list);
                        }
                        request = flippedRequest;
                        res = flippedRes;
                    }
                }
            }
            if (!res.ok && res.status === 400 && /stream/i.test(lib.errorMessage(res)) && request.json) {
                // Streaming-only gateway: retry with stream:true, remember it.
                request = Object.assign({}, request, {
                    json: Object.assign({}, request.json, { stream: true }),
                });
                res = await fetchVia(provider, request);
                if (res.ok && !streamProviders[provider.id]) {
                    const next = Object.assign({}, prefs());
                    next.streamProviders = Object.assign({}, streamProviders, {
                        [provider.id]: true,
                    });
                    prefsStore.Set(next);
                }
            }
            if (!res.ok && (res.status === 503 || res.status === 429)) {
                // Transient upstream overload; one delayed retry.
                await new Promise((resolve) => setTimeout(resolve, 2000));
                res = await fetchVia(provider, request);
            }
            if (!res.ok && res.status === 403 && !chosenProfile) {
                // Gateway may only serve the official Codex client; retry
                // wearing its identity and remember if that works.
                const retryStarted = Date.now();
                res = await fetchVia(provider, lib.withCodexIdentity(request));
                let profile = true;
                if (!res.ok) {
                    res = await fetchVia(provider, lib.withCodexIdentity(request, "desktop"));
                    profile = "desktop";
                }
                if (res.ok) {
                    const next = Object.assign({}, prefs());
                    next.codexProviders = Object.assign({}, codexProviders, {
                        [provider.id]: profile,
                    });
                    prefsStore.Set(next);
                    record = { ok: true, ms: Date.now() - retryStarted, status: res.status, at: Date.now() };
                    const all = Object.assign({}, results());
                    all[key] = record;
                    resultsStore.Set(all);
                    delete testing[key];
                    publishBadges();
                    fire();
                    return record;
                }
            }
            const ms = Date.now() - started;
            record = res.ok
                ? { ok: true, ms, status: res.status, at: Date.now() }
                : { ok: false, ms, status: res.status, error: lib.errorMessage(res), at: Date.now() };
        } catch (e) {
            record = {
                ok: false,
                ms: Date.now() - started,
                status: 0,
                error: String(e && e.message ? e.message : e),
                at: Date.now(),
            };
        }
        const all = Object.assign({}, results());
        all[key] = record;
        resultsStore.Set(all);
        delete testing[key];
        publishBadges();
        fire();
        return record;
    }

    async function runBatch(items, label) {
        if (batch) {
            Toast.Info("已有批量测速在运行");
            return;
        }
        if (!items.length) {
            Toast.Info("没有可测速的模型，先获取模型列表");
            return;
        }
        batch = { label, total: items.length, done: 0, cancel: false };
        fire();
        let ok = 0;
        let failed = 0;
        let fastest = null;
        await lib.runPool(
            items,
            prefs().concurrency || 4,
            async (item) => {
                const record = await testOne(item.provider, item.model);
                if (record && record.ok) {
                    ok++;
                    if (!fastest || record.ms < fastest.ms) {
                        fastest = { ms: record.ms, name: item.provider.name + " / " + item.model };
                    }
                } else if (record) {
                    failed++;
                }
                if (batch) batch.done++;
                fire();
            },
            () => !batch || batch.cancel
        );
        const cancelled = batch && batch.cancel;
        batch = null;
        fire();
        Toast.Success(
            label + (cancelled ? "已停止" : "完成") + "：成功 " + ok + "，失败 " + failed,
            fastest ? "最快 " + fastest.name + " · " + lib.formatMs(fastest.ms) : undefined
        );
    }

    function batchItems(providerList) {
        const items = [];
        for (const provider of providerList) {
            for (const model of provider.models || []) items.push({ provider, model });
        }
        return items;
    }

    function openForm(provider) {
        editing = { id: provider ? provider.id : null };
        formApiType = provider ? provider.apiType || "chat" : "chat";
        formClientProfile = provider ? provider.clientProfile || "" : "";
        formKeyOptional = provider ? !!provider.keyOptional : false;
        formClearKey = false;
        nameEditor.SetText(provider ? provider.name : "");
        urlEditor.SetText(provider ? provider.baseUrl : "");
        proxyEditor.SetText(provider ? provider.proxy || "" : "");
        keyEditor.SetText("");
        fire();
    }

    async function saveForm() {
        const name = nameEditor.Text().trim();
        const baseUrl = lib.normalizeBaseUrl(urlEditor.Text());
        const apiKey = keyEditor.Text().trim();
        const list = providers().slice();
        let provider = editing && editing.id ? list.find((p) => p.id === editing.id) : null;
        if (!name || (!baseUrl && !(provider && lib.isBuiltinProvider(provider)))) {
            Toast.Error(
                provider && lib.isBuiltinProvider(provider)
                    ? "名称不能为空"
                    : "名称和接口地址不能为空"
            );
            return;
        }
        if (!provider) {
            provider = {
                id: uniqueId(lib.slugify(name, lib.slugify(lib.hostOf(baseUrl))), list, null),
                models: [],
                enabled: true,
                hasKey: false,
            };
            list.push(provider);
        }
        provider.name = name;
        provider.baseUrl = baseUrl;
        provider.apiType = formApiType;
        provider.clientProfile = formClientProfile;
        provider.proxy = proxyEditor.Text().trim();
        if (!provider.baseUrl) provider.fetchError = "";
        provider.keyOptional = formKeyOptional;
        if (formClearKey && provider.hasKey) {
            await Secrets.DeleteAsync(secretKey(provider.id));
            provider.hasKey = false;
        }
        if (apiKey) {
            const saved = await Secrets.SetAsync(secretKey(provider.id), apiKey);
            if (saved) {
                provider.hasKey = true;
            } else {
                Toast.Error(
                    "密钥未能保存到系统钥匙串",
                    "Linux 需要 Secret Service（gnome-keyring / KWallet）；服务商本身已保存，可稍后重试填密钥。"
                );
            }
        }
        editing = null;
        keyEditor.SetText("");
        expandedId = provider.id;
        saveProviders(list);
        Toast.Success("已保存服务商：" + name);
    }

    async function deleteProvider(provider) {
        const confirmed = await Dialog.ConfirmAsync({
            title: "删除服务商？",
            body: "将删除「" + provider.name + "」及其保存的密钥和测速记录。",
            confirmLabel: "删除",
            cancelLabel: "取消",
            destructive: true,
        });
        if (!confirmed) return;
        await Secrets.DeleteAsync(secretKey(provider.id));
        const all = Object.assign({}, results());
        for (const key of Object.keys(all)) {
            if (key.indexOf(provider.id + "\n") === 0) delete all[key];
        }
        resultsStore.Set(all);
        if (expandedId === provider.id) expandedId = null;
        saveProviders(providers().filter((p) => p.id !== provider.id));
        publishBadges();
    }

    async function addProviders(entries, label) {
        const list = providers().slice();
        let added = 0;
        let skipped = 0;
        let keyed = 0;
        for (const entry of entries) {
            const baseUrl = lib.normalizeBaseUrl(entry.baseUrl);
            if (!entry.name || (!baseUrl && !entry.authId)) continue;
            const existing = list.find(
                (p) =>
                    (baseUrl && p.baseUrl === baseUrl && p.name === entry.name) ||
                    (entry.authId && (p.id === entry.authId || lib.slugify(p.name) === entry.authId))
            );
            if (existing) {
                // Fill in what the entry knows: key, endpoint, model list.
                let touched = false;
                if (entry.apiKey) {
                    existing.hasKey = await Secrets.SetAsync(secretKey(existing.id), entry.apiKey);
                    if (existing.hasKey) keyed++;
                    touched = true;
                }
                if (baseUrl && existing.baseUrl !== baseUrl) {
                    existing.baseUrl = baseUrl;
                    touched = true;
                }
                if (entry.apiType) existing.apiType = entry.apiType === "responses" ? "responses" : "chat";
                if (entry.models && entry.models.length) {
                    const merged = (existing.models || []).slice();
                    for (const model of entry.models) {
                        if (merged.indexOf(model) < 0) merged.push(model);
                    }
                    existing.models = merged;
                    touched = true;
                }
                if (!touched) skipped++;
                continue;
            }
            const provider = {
                id: uniqueId(entry.authId || lib.slugify(entry.name, lib.slugify(lib.hostOf(baseUrl))), list, null),
                name: entry.name,
                baseUrl,
                apiType: entry.apiType === "responses" ? "responses" : "chat",
                keyOptional: !!entry.keyOptional,
                enabled: true,
                hasKey: false,
                models: entry.models || [],
            };
            if (entry.apiKey) {
                provider.hasKey = await Secrets.SetAsync(secretKey(provider.id), entry.apiKey);
            }
            list.push(provider);
            added++;
        }
        saveProviders(list);
        Toast.Success(
            label +
                "：新增 " +
                added +
                " 个" +
                (keyed ? "，为已有服务商填入密钥 " + keyed + " 个" : "") +
                (skipped ? "，跳过已有 " + skipped + " 个" : "")
        );
    }

    function parseImport(text) {
        const data = JSON.parse(text);
        const entries = [];
        const push = (name, baseUrl, apiKey, apiType, models, authId) =>
            entries.push({ name, baseUrl, apiKey, apiType, models, authId });
        if (Array.isArray(data)) {
            for (const item of data) {
                push(
                    item.name,
                    item.baseUrl || item.base_url || item.url,
                    item.apiKey || item.api_key || item.key,
                    item.apiType || item.type,
                    item.models
                );
            }
        } else if (data && Array.isArray(data.providers)) {
            for (const item of data.providers) {
                push(
                    item.name,
                    item.baseUrl || item.base_url || item.url,
                    item.apiKey || item.api_key || item.key,
                    item.apiType || item.type,
                    item.models
                );
            }
        } else if (
            data &&
            ((data.provider && typeof data.provider === "object") ||
                (data.providers && typeof data.providers === "object"))
        ) {
            // opencode.json shape; newer configs use "providers" and put
            // the endpoint/key under settings or credential instead of options.
            const root = data.provider || data.providers;
            for (const id of Object.keys(root)) {
                const item = root[id] || {};
                const options = item.options || {};
                const settings = item.settings || {};
                const credential = item.credential || {};
                const rawKey =
                    options.apiKey || settings.apiKey || credential.key || credential.apiKey || item.apiKey;
                push(
                    item.name || id,
                    options.baseURL ||
                        options.baseUrl ||
                        settings.baseURL ||
                        settings.baseUrl ||
                        item.baseURL ||
                        item.baseUrl ||
                        item.url,
                    rawKey && String(rawKey).indexOf("{env:") !== 0 ? rawKey : null,
                    item.npm === "@ai-sdk/openai" ||
                        String(item.package || "").indexOf("responses") >= 0 ||
                        item.api === "openai"
                        ? "responses"
                        : "chat",
                    item.models ? Object.keys(item.models) : [],
                    id
                );
            }
        } else if (data && typeof data === "object") {
            // opencode auth.json shape: { "<provider-id>": { "type": "api", "key": "..." } }
            // Built-in providers keep their keys there, not in opencode.jsonc.
            const builtinBaseUrls = {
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
            };
            for (const id of Object.keys(data)) {
                const item = data[id] || {};
                const apiKey = item.key || item.apiKey || item.access;
                if (!apiKey) continue;
                const preset = lib.PRESETS.find((p) => lib.slugify(p.name) === id);
                push(
                    preset ? preset.name : id,
                    preset ? preset.baseUrl : builtinBaseUrls[id],
                    apiKey,
                    preset ? preset.apiType : "chat",
                    [],
                    id
                );
            }
        }
        return entries.filter((e) => e.name && e.baseUrl);
    }

    // Read ~/.config/opencode/opencode.jsonc (and auth.json where it
    // exists) directly through a helper process and import every
    // provider with its key, so nothing has to be copy-pasted.
    async function readConfigEntries() {
        const windows = App.Platform === "windows";
        const spec = windows
            ? {
                  program: "powershell",
                  args: [
                      "-NoProfile",
                      "-Command",
                      "function Emit($label,$f){Write-Output $label;" +
                          "if(Test-Path $f){[Convert]::ToBase64String([IO.File]::ReadAllBytes($f))}else{Write-Output ''}};" +
                          "$c=Join-Path $env:USERPROFILE '.config\\opencode';" +
                          "$f=Join-Path $c 'opencode.jsonc';" +
                          "if(!(Test-Path $f)){$f=Join-Path $c 'opencode.json'};" +
                          "Emit '==CONFIG==' $f;" +
                          "Emit '==AUTH==' (Join-Path $c 'auth.json');" +
                          "Emit '==AUTH==' (Join-Path $env:USERPROFILE '.local\\share\\opencode\\auth.json')",
                  ],
              }
            : {
                  program: "sh",
                  args: [
                      "-c",
                      'emit(){ echo "$1"; if [ -f "$2" ]; then base64 "$2" | tr -d "\\n"; echo; else echo; fi; };' +
                          'c="$HOME/.config/opencode"; f="$c/opencode.jsonc"; [ -f "$f" ] || f="$c/opencode.json";' +
                          'emit "==CONFIG==" "$f";' +
                          'emit "==AUTH==" "$c/auth.json";' +
                          'emit "==AUTH==" "$HOME/.local/share/opencode/auth.json"',
                  ],
              };
        try {
            const read = await Process.RunAsync(spec);
            if (!read.ok) throw new Error(read.stderr || read.error || "读取配置失败");
            const entries = [];
            let configKeys = null;
            let section = null;
            for (const line of String(read.stdout || "").split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed === "==CONFIG==" || trimmed === "==AUTH==") {
                    section = trimmed;
                    continue;
                }
                if (!section || !trimmed) continue;
                const text = lib.base64DecodeUtf8(trimmed);
                if (section === "==CONFIG==") {
                    // opencode.jsonc may carry comments; normalize first.
                    const parsed = lib.parseJsonc(text);
                    configKeys = parsed && typeof parsed === "object" ? Object.keys(parsed) : [];
                    entries.push(...parseImport(JSON.stringify(parsed)));
                } else {
                    entries.push(...parseImport(text));
                }
                section = null;
            }
            return { entries, configKeys };
        } catch (e) {
            return { entries: [], configKeys: null, error: e };
        }
    }

    async function importFromConfig() {
        const { entries, configKeys, error } = await readConfigEntries();
        if (error) {
            Toast.Error("从配置导入失败", String(error && error.message ? error.message : error));
            return;
        }
        if (!entries.length) {
            Toast.Info(
                "配置里没解析到服务商",
                configKeys
                    ? "已读到 opencode.jsonc，顶层字段：" + (configKeys.join(", ") || "（空）")
                    : "没读到 opencode.jsonc，请确认它在 ~/.config/opencode/ 下。"
            );
            return;
        }
        await addProviders(entries, "从配置导入");
    }

    // Pull the provider/model list straight from OpenCode's own catalog
    // (Models.List: built-in and configured providers alike), enriched
    // with endpoint/key from the config file where available.
    async function importFromOpencode() {
        let catalog = [];
        try {
            catalog = Models.List() || [];
        } catch (e) {
            catalog = [];
        }
        const { entries: configEntries } = await readConfigEntries();
        const byId = {};
        for (const entry of configEntries) {
            const id = entry.authId || lib.slugify(entry.name);
            byId[id] = Object.assign({}, byId[id] || {}, entry);
        }
        const grouped = {};
        for (const item of catalog) {
            if (!item || !item.providerId || !item.modelId) continue;
            if (!grouped[item.providerId]) {
                grouped[item.providerId] = {
                    name: item.providerName || item.providerId,
                    models: [],
                };
            }
            if (grouped[item.providerId].models.indexOf(item.modelId) < 0) {
                grouped[item.providerId].models.push(item.modelId);
            }
        }
        const entries = [];
        const seen = {};
        for (const id of Object.keys(grouped)) {
            const fromConfig = byId[id] || {};
            seen[id] = true;
            entries.push({
                name: fromConfig.name || grouped[id].name,
                baseUrl: fromConfig.baseUrl || lib.builtinBaseUrl(id),
                apiKey: fromConfig.apiKey,
                apiType: fromConfig.apiType,
                models: grouped[id].models,
                authId: id,
            });
        }
        for (const id of Object.keys(byId)) {
            if (!seen[id]) entries.push(byId[id]);
        }
        if (!entries.length) {
            Toast.Info("opencode 目录里没有供应商", "Models.List 为空，配置文件里也没解析到服务商。");
            return;
        }
        await addProviders(entries, "从 opencode 获取");
    }

    async function exportConfig() {
        const enabled = providers().filter((p) => p.enabled);
        if (!enabled.length) {
            Toast.Info("没有已启用的服务商可导出");
            return;
        }
        const includeKeys = await Dialog.ConfirmAsync({
            title: "复制 opencode 配置",
            body: "配置里是否包含真实 API 密钥？选「用占位符」会写成 {env:XXX_API_KEY}，更适合分享和提交到仓库。",
            confirmLabel: "包含真实密钥",
            cancelLabel: "用占位符",
        });
        const keys = {};
        if (includeKeys) {
            for (const provider of enabled) keys[provider.id] = await getApiKey(provider);
        }
        const text = JSON.stringify(lib.buildExportConfig(providers(), keys), null, 2);
        System.CopyText(text);
        Toast.Success(
            "已复制 opencode 配置（" + enabled.length + " 个服务商）",
            "粘贴合并到 ~/.config/opencode/opencode.json 的 provider 字段即可。"
        );
    }

    // Write the enabled providers (with keys) into the host's
    // ~/.config/opencode/opencode.jsonc so OpenCode itself can call
    // their models. The plugin API cannot write the host config, so a
    // small helper process does the file IO; content travels as base64.
    function disableFailedModels(provider) {
        const all = results();
        const next = Object.assign({}, prefs());
        const map = Object.assign({}, next.disabledModels || {});
        let count = 0;
        const scope = provider ? [provider] : providers();
        for (const p of scope) {
            for (const model of p.models || []) {
                const result = all[p.id + "\n" + model];
                if (result && !result.ok && !map[p.id + "/" + model]) {
                    map[p.id + "/" + model] = true;
                    count += 1;
                }
            }
        }
        next.disabledModels = map;
        prefsStore.Set(next);
        fire();
        Toast.Info(
            count ? "已禁用 " + count + " 个失败模型" : "没有新的失败模型可禁用",
            "点「同步到 opencode」后在 opencode 里生效；模型行可单独恢复。"
        );
    }

    function syncProfiles(list) {
        const auto = prefs().codexProviders || {};
        const map = {};
        for (const provider of list) {
            const profile =
                provider.clientProfile ||
                (auto[provider.id] === true ? "codex-cli" : auto[provider.id]);
            if (profile && profile !== "none") map[provider.id] = profile;
        }
        return map;
    }

    async function syncToOpencode() {
        const allEnabled = providers().filter((p) => p.enabled);
        const enabled = allEnabled.filter((p) => !lib.isBuiltinProvider(p));
        const builtinSkipped = allEnabled.length - enabled.length;
        const disabledCount = Object.keys(disabledModels()).length;
        const disabledProviderCount = Object.keys(disabledProviders()).length;
        if (!enabled.length && !disabledCount && !disabledProviderCount) {
            Toast.Info(
                builtinSkipped
                    ? "已启用的都是 OpenCode 自带供应商，无需同步（同步会覆盖自带模型元数据）"
                    : "没有已启用的服务商可同步"
            );
            return;
        }
        const ok = await Dialog.ConfirmAsync({
            title: "同步到 opencode",
            body:
                "把 " +
                enabled.length +
                " 个已启用服务商（含真实 API 密钥明文）写入 ~/.config/opencode/opencode.jsonc，" +
                "这样 OpenCode 自带的模型管理里就能选、能调用。原文件会备份为 .bak；" +
                "文件会被重写为标准 JSON，原有注释会丢失（备份里还在）。同步后重启 Rune 生效。" +
                (builtinSkipped
                    ? "另有 " + builtinSkipped + " 个 OpenCode 自带供应商（如 NVIDIA）会被跳过，避免覆盖自带模型元数据。"
                    : "") +
                (disabledCount
                    ? "同时写入 " + disabledCount + " 个自带模型的禁用标记，重启后它们不再出现在模型选择器里。"
                    : "") +
                (disabledProviderCount
                    ? "同时禁用 " + disabledProviderCount + " 个供应商（disabled_providers）。"
                    : ""),
            confirmLabel: "同步",
            cancelLabel: "取消",
        });
        if (!ok) return;
        const windows = App.Platform === "windows";
        const readSpec = windows
            ? {
                  program: "powershell",
                  args: [
                      "-NoProfile",
                      "-Command",
                      "$d=Join-Path $env:USERPROFILE '.config\\opencode';" +
                          "$f=Join-Path $d 'opencode.jsonc';" +
                          "if(!(Test-Path $f) -and (Test-Path (Join-Path $d 'opencode.json'))){$f=Join-Path $d 'opencode.json'};" +
                          "Write-Output $f;" +
                          "if(Test-Path $f){[Convert]::ToBase64String([IO.File]::ReadAllBytes($f))}",
                  ],
              }
            : {
                  program: "sh",
                  args: [
                      "-c",
                      'd="$HOME/.config/opencode"; f="$d/opencode.jsonc";' +
                          '[ -f "$f" ] || { [ -f "$d/opencode.json" ] && f="$d/opencode.json"; };' +
                          'echo "$f"; [ -f "$f" ] && base64 "$f" | tr -d "\\n"',
                  ],
              };
        try {
            const read = await Process.RunAsync(readSpec);
            if (!read.ok) throw new Error(read.stderr || read.error || "读取配置失败");
            const lines = String(read.stdout || "").split(/\r?\n/);
            const path = (lines[0] || "").trim();
            const existingText = lines[1] ? lib.base64DecodeUtf8(lines[1].trim()) : "";
            const existing = existingText.trim() ? lib.parseJsonc(existingText) : {};
            const keys = {};
            for (const provider of enabled) keys[provider.id] = await getApiKey(provider);
            const merged = lib.mergeProviderConfig(
                existing,
                lib.buildExportConfig(enabled, keys, syncProfiles(enabled)),
                lib.buildExportConfigV2(enabled, keys, syncProfiles(enabled))
            );
            const builtinIds = providers()
                .filter((p) => lib.isBuiltinProvider(p))
                .map((p) => p.id);
            lib.stripProxySettings(merged);
            lib.applyDisabledModels(merged, disabledModels(), builtinIds);
            lib.applyDisabledProviders(
                merged,
                disabledProviders(),
                providers().map((p) => p.id)
            );
            const payload = lib.base64EncodeUtf8(JSON.stringify(merged, null, 2) + "\n");
            const writeSpec = windows
                ? {
                      program: "powershell",
                      args: [
                          "-NoProfile",
                          "-Command",
                          "$b=[Console]::In.ReadToEnd();" +
                              "$bytes=[Convert]::FromBase64String($b.Trim());" +
                              "$d=Join-Path $env:USERPROFILE '.config\\opencode';" +
                              "[IO.Directory]::CreateDirectory($d)|Out-Null;" +
                              "$f=Join-Path $d 'opencode.jsonc';" +
                              "if(!(Test-Path $f) -and (Test-Path (Join-Path $d 'opencode.json'))){$f=Join-Path $d 'opencode.json'};" +
                              "if(Test-Path $f){Copy-Item $f ($f+'.bak') -Force};" +
                              "[IO.File]::WriteAllBytes($f,$bytes);Write-Output $f",
                      ],
                      stdin: payload,
                  }
                : {
                      program: "sh",
                      args: [
                          "-c",
                          'd="$HOME/.config/opencode"; mkdir -p "$d"; f="$d/opencode.jsonc";' +
                              '[ -f "$f" ] || { [ -f "$d/opencode.json" ] && f="$d/opencode.json"; };' +
                              '[ -f "$f" ] && cp "$f" "$f.bak";' +
                              'base64 -d > "$f.tmp" && mv "$f.tmp" "$f" && echo "$f"',
                      ],
                      stdin: payload,
                  };
            const written = await Process.RunAsync(writeSpec);
            if (!written.ok) throw new Error(written.stderr || written.error || "写入配置失败");
            Toast.Success(
                "已同步 " + enabled.length + " 个服务商到 opencode",
                "重启 Rune 后即可在模型选择器里调用。原配置备份为 .bak。"
            );
        } catch (e) {
            Toast.Error("同步失败", String(e && e.message ? e.message : e));
        }
    }

    function formatTime(ts) {
        if (!ts) return "";
        const d = new Date(ts);
        const pad = (n) => (n < 10 ? "0" + n : "" + n);
        return (
            d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
            " " + pad(d.getHours()) + ":" + pad(d.getMinutes())
        );
    }

    function sortedModels(provider) {
        const query = searchEditor.Text().trim().toLowerCase();
        let models = (provider.models || []).filter(
            (m) => !query || m.toLowerCase().indexOf(query) !== -1
        );
        if (prefs().sortByLatency) {
            const all = results();
            const rank = (model) => {
                const r = all[resultKey(provider.id, model)];
                if (r && r.ok) return r.ms;
                if (r) return 1e12;
                return 1e13;
            };
            models = models.slice().sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
        }
        return models;
    }

    function modelRow(provider, model) {
        const key = resultKey(provider.id, model);
        const result = results()[key];
        const isTesting = !!testing[key];
        const tier = result && result.ok ? lib.latencyTier(result.ms) : null;
        const dotColor = isTesting
            ? "accent"
            : result
              ? result.ok
                  ? ui.hex(tier.color)
                  : ui.hex("#ef4444")
              : "surface-4";
        const children = [
            ui.box({ key: "dot", w: 8, h: 8, radius: 4, fill: dotColor }),
            ui.text(model, {
                key: "name",
                size: 12,
                mono: true,
                grow: 1,
                shrink: true,
                truncate: true,
                selectable: true,
                color: provider.enabled ? "text-base" : "text-weaker",
            }),
        ];
        if (isTesting) {
            children.push(ui.loader({ key: "spin", size: 14 }));
            children.push(ui.text("测速中…", { key: "st", size: 12, color: "text-weak" }));
        } else if (result && result.ok) {
            children.push(
                ui.text(lib.formatMs(result.ms), {
                    key: "ms",
                    size: 12,
                    weight: "semibold",
                    tabular: true,
                    color: ui.hex(tier.color),
                })
            );
            children.push(ui.text(tier.label, { key: "tier", size: 11, color: ui.hex(tier.color) }));
        } else if (result) {
            children.push(
                ui.text("失败 " + (result.status || ""), {
                    key: "fail",
                    size: 12,
                    weight: "semibold",
                    color: "status-danger",
                })
            );
            if (result.error) {
                children.push(
                    ui.text(result.error, {
                        key: "err",
                        size: 11,
                        color: "text-weaker",
                        maxW: 260,
                        truncate: true,
                        help: result.error,
                    })
                );
            }
        } else {
            children.push(ui.text("未测", { key: "none", size: 12, color: "text-weaker" }));
        }
        children.push(
            ui.select({
                key: "model-profile-" + key,
                label: "官方客户端模拟（" + model + "）",
                value: (prefs().modelProfiles || {})[key] || "inherit",
                w: 132,
                options: [
                    { value: "inherit", label: "跟随供应商" },
                    { value: "none", label: "不模拟" },
                    { value: "codex-cli", label: "Codex CLI" },
                    { value: "codex-desktop", label: "Codex Desktop" },
                    { value: "claude-code", label: "Claude Code" },
                ],
                onChange: (event) => {
                    const next = Object.assign({}, prefs());
                    const map = Object.assign({}, next.modelProfiles || {});
                    const value = (event && event.value) || "inherit";
                    if (value === "inherit") delete map[key];
                    else map[key] = value;
                    next.modelProfiles = map;
                    prefsStore.Set(next);
                    fire();
                },
            })
        );
        children.push(
            ui.button({
                key: "test",
                text: "测速",
                size: "small",
                variant: "outline",
                disabled: isTesting || !!batch,
                onPress: () => testOne(provider, model),
            })
        );
        if (lib.isBuiltinProvider(provider) || isModelDisabled(provider, model)) {
            const modelDisabled = isModelDisabled(provider, model);
            children.push(
                ui.button({
                    key: "toggle-disabled",
                    text: modelDisabled ? "已禁用" : "禁用",
                    size: "small",
                    variant: modelDisabled ? "danger" : "ghost",
                    onPress: () => toggleModelDisabled(provider, model),
                })
            );
        }
        return ui.row(
            { key: "model-" + model, align: "center", gap: 8, px: 8, py: 5, radius: 6, hover: "surface-hover" },
            children
        );
    }

    function providerCard(provider) {
        const expanded = expandedId === provider.id;
        const models = provider.models || [];
        const keyState = provider.hasKey
            ? "已保存密钥"
            : provider.keyOptional
              ? "无需密钥"
              : "未填密钥";
        const meta =
            (provider.apiType === "responses" ? "Responses 接口" : "OpenAI 兼容") +
            " · " + (provider.baseUrl || "未设置接口地址") + " · " + keyState +
            " · " + models.length + " 个模型" +
            (provider.proxy ? " · 代理 " + provider.proxy : "") +
            (provider.fetchedAt ? " · 获取于 " + formatTime(provider.fetchedAt) : "");

        const children = [
            ui.row(
                {
                    key: "head",
                    align: "center",
                    gap: 8,
                    hover: "surface-hover",
                    radius: 6,
                    px: 4,
                    py: 2,
                    onPress: () => {
                        expandedId = expanded ? null : provider.id;
                        fire();
                    },
                },
                [
                ui.text(provider.name, {
                    key: "name",
                    size: 14,
                    weight: "semibold",
                    color: provider.enabled ? "text-strong" : "text-weaker",
                    truncate: true,
                    shrink: true,
                }),
                ui.badge({ key: "type", text: provider.apiType === "responses" ? "Responses" : "Chat" }),
                ...(lib.isBuiltinProvider(provider)
                    ? [ui.badge({ key: "builtin", text: "自带·不同步" })]
                    : []),
                ui.spacer({ key: "sp", grow: 1 }),
                ui.switch({
                    key: "enabled",
                    label: "启用 " + provider.name,
                    checked: !!provider.enabled,
                    onChange: (event) => {
                        const list = providers().slice();
                        const target = list.find((p) => p.id === provider.id);
                        if (target) target.enabled = !!(event && event.checked);
                        saveProviders(list);
                    },
                }),
                ]
            ),
            ui.text(meta, { key: "meta", size: 12, color: "text-weak", truncate: true, selectable: true }),
        ];
        if (provider.fetchError) {
            children.push(
                ui.text("获取模型失败：" + provider.fetchError, {
                    key: "ferr",
                    size: 12,
                    color: "status-danger",
                    wrap: true,
                })
            );
        }
        children.push(
            ui.row({ key: "actions", gap: 8, wrap: true, align: "center" }, [
                ui.button({
                    key: "fetch",
                    text: "获取模型",
                    size: "small",
                    variant: "outline",
                    loading: !!fetching[provider.id],
                    onPress: () => fetchModels(provider),
                }),
                ui.button({
                    key: "batch",
                    text: "批量测速",
                    size: "small",
                    variant: "outline",
                    disabled: !models.length || !!batch,
                    onPress: () => runBatch(batchItems([provider]), provider.name + " 批量测速"),
                }),
                ui.button({
                    key: "disable-failed",
                    text: "禁用失败模型",
                    size: "small",
                    variant: "ghost",
                    onPress: () => disableFailedModels(provider),
                }),
                ui.button({
                    key: "toggle",
                    text: expanded ? "收起模型" : "展开模型",
                    size: "small",
                    variant: "ghost",
                    disabled: !models.length,
                    onPress: () => {
                        expandedId = expanded ? null : provider.id;
                        fire();
                    },
                }),
                ui.spacer({ key: "sp2", grow: 1 }),
                ui.text("模拟客户端", { key: "cpl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "client-profile-" + provider.id,
                    label: "模拟客户端（" + provider.name + "，批量设置全部模型）",
                    value: provider.clientProfile || "",
                    w: 170,
                    options: lib.CLIENT_PROFILES,
                    onChange: (event) => {
                        const value = (event && event.value) || "";
                        const list = providers().slice();
                        const target = list.find((p) => p.id === provider.id);
                        if (target) target.clientProfile = value;
                        saveProviders(list);
                        const next = Object.assign({}, prefs());
                        const map = Object.assign({}, next.modelProfiles || {});
                        for (const key of Object.keys(map)) {
                            if (key.indexOf(provider.id + "/") === 0) delete map[key];
                        }
                        next.modelProfiles = map;
                        prefsStore.Set(next);
                        fire();
                        Toast.Info(
                            provider.name + " 模拟客户端已批量设置",
                            "全部模型的测速与同步调用都按此身份；单个模型仍可在模型行单独改。"
                        );
                    },
                }),
                ...([
                          ui.button({
                              key: "toggle-provider-disabled",
                              text: disabledProviders()[provider.id] ? "已禁用供应商" : "禁用供应商",
                              size: "small",
                              variant: disabledProviders()[provider.id] ? "danger" : "ghost",
                              onPress: () => toggleProviderDisabled(provider),
                          }),
                      ]),
                ui.button({
                    key: "edit",
                    text: "编辑",
                    size: "small",
                    variant: "ghost",
                    onPress: () => openForm(provider),
                }),
                ui.button({
                    key: "del",
                    text: "删除",
                    size: "small",
                    variant: "ghost",
                    onPress: () => deleteProvider(provider),
                }),
            ])
        );

        if (expanded && models.length) {
            const visible = sortedModels(provider);
            const rows = visible.slice(0, MAX_ROWS).map((model) => modelRow(provider, model));
            children.push(ui.divider({ key: "div" }));
            children.push(
                ui.row({ key: "tools", gap: 8, align: "center", wrap: true }, [
                    ui.field({
                        key: "search",
                        editor: searchEditor,
                        placeholder: "搜索模型…",
                        label: "搜索模型",
                        size: "small",
                        w: 220,
                    }),
                    ui.checkbox({
                        key: "sort",
                        text: "按延迟排序",
                        checked: !!prefs().sortByLatency,
                        onChange: (event) => {
                            const next = Object.assign({}, prefs());
                            next.sortByLatency = !!(event && event.checked);
                            prefsStore.Set(next);
                            fire();
                        },
                    }),
                    ui.text("并发", { key: "cl", size: 12, color: "text-weak" }),
                    ui.select({
                        key: "conc",
                        label: "批量测速并发数",
                        value: String(prefs().concurrency || 4),
                        w: 72,
                        options: [
                            { value: "1", label: "1" },
                            { value: "2", label: "2" },
                            { value: "4", label: "4" },
                            { value: "8", label: "8" },
                        ],
                        onChange: (event) => {
                            const next = Object.assign({}, prefs());
                            next.concurrency = parseInt(event && event.value, 10) || 4;
                            prefsStore.Set(next);
                            fire();
                        },
                    }),
                    ui.text("共 " + visible.length + " 个", { key: "count", size: 12, color: "text-weaker" }),
                ])
            );
            children.push(ui.col({ key: "models", gap: 2 }, rows));
            if (visible.length > MAX_ROWS) {
                children.push(
                    ui.text("只显示前 " + MAX_ROWS + " 个，用搜索缩小范围（批量测速仍测全部）。", {
                        key: "more",
                        size: 12,
                        color: "text-weaker",
                    })
                );
            }
        }

        if (editing && editing.id === provider.id) children.push(formCard());

        return ui.col(
            {
                key: "provider-" + provider.id,
                gap: 8,
                pad: 12,
                radius: 10,
                fill: "surface-1",
                border: "border-weak",
                opacity: provider.enabled ? 1 : 0.65,
            },
            children
        );
    }

    function formCard() {
        const isEdit = !!(editing && editing.id);
        const current = isEdit ? providers().find((p) => p.id === editing.id) : null;
        const field = (key, label, editor, placeholder, extra) =>
            ui.col({ key, gap: 4 }, [
                ui.text(label, { key: "l", size: 12, color: "text-weak" }),
                ui.field(Object.assign(
                    { key: "f", editor, placeholder, label, w: "full", dir: "ltr" },
                    extra || {}
                )),
            ]);
        const children = [
            ui.text(isEdit ? "编辑服务商" : "添加服务商", {
                key: "title",
                size: 14,
                weight: "semibold",
                color: "text-strong",
            }),
            field("name", "名称", nameEditor, "例如 NVIDIA(TKA)"),
            field("url", "接口地址（Base URL）", urlEditor, "https://integrate.api.nvidia.com/v1", { mono: true }),
            field(
                "proxy",
                "代理（可选，测速与获取模型时使用）",
                proxyEditor,
                "http://127.0.0.1:7890 或 socks5://127.0.0.1:1080，留空不用代理",
                { mono: true }
            ),
            field(
                "key",
                current && current.hasKey ? "API 密钥（已保存，留空不改）" : "API 密钥",
                keyEditor,
                Secrets.Available() ? "存入系统钥匙串，不写入插件数据" : "当前系统无可用钥匙串，密钥将无法保存",
                { secure: true, mono: true }
            ),
            ui.row({ key: "opts", gap: 12, align: "center", wrap: true }, [
                ui.text("接口类型", { key: "tl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "type",
                    label: "接口类型",
                    value: formApiType,
                    w: 190,
                    options: [
                        { value: "chat", label: "OpenAI 兼容（Chat）" },
                        { value: "responses", label: "Responses 接口" },
                    ],
                    onChange: (event) => {
                        formApiType = event && event.value === "responses" ? "responses" : "chat";
                        fire();
                    },
                }),
                ui.text("官方客户端模拟", { key: "cpl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "form-client-profile",
                    label: "官方客户端模拟",
                    value: formClientProfile,
                    w: 190,
                    options: lib.CLIENT_PROFILES,
                    onChange: (event) => {
                        formClientProfile = (event && event.value) || "";
                        fire();
                    },
                }),
                ui.checkbox({
                    key: "optional",
                    text: "无需密钥",
                    checked: formKeyOptional,
                    onChange: (event) => {
                        formKeyOptional = !!(event && event.checked);
                        fire();
                    },
                }),
                current && current.hasKey
                    ? ui.checkbox({
                          key: "clear",
                          text: "清除已保存密钥",
                          checked: formClearKey,
                          onChange: (event) => {
                              formClearKey = !!(event && event.checked);
                              fire();
                          },
                      })
                    : ui.spacer({ key: "none", w: 1 }),
            ]),
            ui.row({ key: "btns", gap: 8 }, [
                ui.button({ key: "save", text: "保存", variant: "primary", onPress: () => saveForm() }),
                ui.button({
                    key: "cancel",
                    text: "取消",
                    variant: "ghost",
                    onPress: () => {
                        editing = null;
                        keyEditor.SetText("");
                        fire();
                    },
                }),
            ]),
        ];
        return ui.col(
            { key: "form", gap: 10, pad: 12, radius: 10, fill: "surface-1", border: "border-base" },
            children
        );
    }

    function importCard() {
        return ui.col(
            { key: "import", gap: 10, pad: 12, radius: 10, fill: "surface-1", border: "border-base" },
            [
                ui.text("导入服务商 JSON", { key: "t", size: 14, weight: "semibold", color: "text-strong" }),
                ui.text(
                    '支持数组 [{ "name": "...", "baseUrl": "https://.../v1", "apiKey": "...", "apiType": "chat" }]、opencode.json 的 provider 结构，或 opencode 的 auth.json（自带供应商的密钥在那里）。密钥会存入系统钥匙串。',
                    { key: "d", size: 12, color: "text-weak", wrap: true }
                ),
                ui.field({
                    key: "f",
                    editor: importEditor,
                    label: "导入 JSON",
                    placeholder: "粘贴 JSON…",
                    multiline: true,
                    mono: true,
                    w: "full",
                    h: 120,
                }),
                ui.row({ key: "btns", gap: 8 }, [
                    ui.button({
                        key: "go",
                        text: "导入",
                        variant: "primary",
                        onPress: async () => {
                            try {
                                const entries = parseImport(importEditor.Text());
                                if (!entries.length) throw new Error("没有解析到服务商");
                                await addProviders(entries, "导入");
                                importEditor.SetText("");
                                showImport = false;
                                fire();
                            } catch (e) {
                                Toast.Error("导入失败", String(e && e.message ? e.message : e));
                            }
                        },
                    }),
                    ui.button({
                        key: "cancel",
                        text: "取消",
                        variant: "ghost",
                        onPress: () => {
                            showImport = false;
                            fire();
                        },
                    }),
                ]),
            ]
        );
    }

    function versionNewer(latest, current) {
        const a = String(latest).replace(/^v/, "").split(".").map(Number);
        const b = String(current).replace(/^v/, "").split(".").map(Number);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return false;
    }

    async function checkUpdate() {
        const repo = repoEditor.Text().trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
            Toast.Error("仓库格式不对", "填 owner/repo，例如 kjj/model-manager");
            return;
        }
        const next = Object.assign({}, prefs());
        next.updateRepo = repo;
        prefsStore.Set(next);
        const mirror = prefs().updateMirror ? "https://gh-proxy.com/" : "";
        Toast.Info("正在检查更新…", repo + (mirror ? "（加速）" : ""));
        const res = await Http.FetchAsync({
            url: mirror + "https://raw.githubusercontent.com/" + repo + "/main/model-manager/plugin.toml",
            method: "GET",
            headers: { "User-Agent": "model-manager/" + VERSION },
            timeout: 30,
        });
        const match = res.ok && res.text ? res.text.match(/version\s*=\s*"([\d.]+)"/) : null;
        if (!match) {
            Toast.Error("检查更新失败", lib.errorMessage(res));
            return;
        }
        const tag = "v" + match[1];
        if (!versionNewer(tag, VERSION)) {
            Toast.Success("已是最新版本", "当前 " + VERSION + "，仓库最新 " + tag);
            return;
        }
        const asset = { name: repo.split("/")[1] + "-main.zip" };
        const ok = await Dialog.ConfirmAsync({
            title: "同步到 opencode",
            body:
                "把 " +
                enabled.length +
                " 个已启用服务商（含真实 API 密钥明文）写入 ~/.config/opencode/opencode.jsonc，" +
                "这样 OpenCode 自带的模型管理里就能选、能调用。原文件会备份为 .bak；" +
                "文件会被重写为标准 JSON，原有注释会丢失（备份里还在）。同步后重启 Rune 生效。" +
                (builtinSkipped
                    ? "另有 " + builtinSkipped + " 个 OpenCode 自带供应商（如 NVIDIA）会被跳过，避免覆盖自带模型元数据。"
                    : "") +
                (disabledCount
                    ? "同时写入 " + disabledCount + " 个自带模型的禁用标记，重启后它们不再出现在模型选择器里。"
                    : "") +
                (disabledProviderCount
                    ? "同时禁用 " + disabledProviderCount + " 个供应商（disabled_providers）。"
                    : ""),
            confirmLabel: "同步",
            cancelLabel: "取消",
        });
        if (!ok) return;
        const windows = App.Platform === "windows";
        const readSpec = windows
            ? {
                  program: "powershell",
                  args: [
                      "-NoProfile",
                      "-Command",
                      "$d=Join-Path $env:USERPROFILE '.config\\opencode';" +
                          "$f=Join-Path $d 'opencode.jsonc';" +
                          "if(!(Test-Path $f) -and (Test-Path (Join-Path $d 'opencode.json'))){$f=Join-Path $d 'opencode.json'};" +
                          "Write-Output $f;" +
                          "if(Test-Path $f){[Convert]::ToBase64String([IO.File]::ReadAllBytes($f))}",
                  ],
              }
            : {
                  program: "sh",
                  args: [
                      "-c",
                      'd="$HOME/.config/opencode"; f="$d/opencode.jsonc";' +
                          '[ -f "$f" ] || { [ -f "$d/opencode.json" ] && f="$d/opencode.json"; };' +
                          'echo "$f"; [ -f "$f" ] && base64 "$f" | tr -d "\\n"',
                  ],
              };
        try {
            const read = await Process.RunAsync(readSpec);
            if (!read.ok) throw new Error(read.stderr || read.error || "读取配置失败");
            const lines = String(read.stdout || "").split(/\r?\n/);
            const path = (lines[0] || "").trim();
            const existingText = lines[1] ? lib.base64DecodeUtf8(lines[1].trim()) : "";
            const existing = existingText.trim() ? lib.parseJsonc(existingText) : {};
            const keys = {};
            for (const provider of enabled) keys[provider.id] = await getApiKey(provider);
            const merged = lib.mergeProviderConfig(
                existing,
                lib.buildExportConfig(enabled, keys, syncProfiles(enabled)),
                lib.buildExportConfigV2(enabled, keys, syncProfiles(enabled))
            );
            const builtinIds = providers()
                .filter((p) => lib.isBuiltinProvider(p))
                .map((p) => p.id);
            lib.stripProxySettings(merged);
            lib.applyDisabledModels(merged, disabledModels(), builtinIds);
            lib.applyDisabledProviders(
                merged,
                disabledProviders(),
                providers().map((p) => p.id)
            );
            const payload = lib.base64EncodeUtf8(JSON.stringify(merged, null, 2) + "\n");
            const writeSpec = windows
                ? {
                      program: "powershell",
                      args: [
                          "-NoProfile",
                          "-Command",
                          "$b=[Console]::In.ReadToEnd();" +
                              "$bytes=[Convert]::FromBase64String($b.Trim());" +
                              "$d=Join-Path $env:USERPROFILE '.config\\opencode';" +
                              "[IO.Directory]::CreateDirectory($d)|Out-Null;" +
                              "$f=Join-Path $d 'opencode.jsonc';" +
                              "if(!(Test-Path $f) -and (Test-Path (Join-Path $d 'opencode.json'))){$f=Join-Path $d 'opencode.json'};" +
                              "if(Test-Path $f){Copy-Item $f ($f+'.bak') -Force};" +
                              "[IO.File]::WriteAllBytes($f,$bytes);Write-Output $f",
                      ],
                      stdin: payload,
                  }
                : {
                      program: "sh",
                      args: [
                          "-c",
                          'd="$HOME/.config/opencode"; mkdir -p "$d"; f="$d/opencode.jsonc";' +
                              '[ -f "$f" ] || { [ -f "$d/opencode.json" ] && f="$d/opencode.json"; };' +
                              '[ -f "$f" ] && cp "$f" "$f.bak";' +
                              'base64 -d > "$f.tmp" && mv "$f.tmp" "$f" && echo "$f"',
                      ],
                      stdin: payload,
                  };
            const written = await Process.RunAsync(writeSpec);
            if (!written.ok) throw new Error(written.stderr || written.error || "写入配置失败");
            Toast.Success(
                "已同步 " + enabled.length + " 个服务商到 opencode",
                "重启 Rune 后即可在模型选择器里调用。原配置备份为 .bak。"
            );
        } catch (e) {
            Toast.Error("同步失败", String(e && e.message ? e.message : e));
        }
    }

    function formatTime(ts) {
        if (!ts) return "";
        const d = new Date(ts);
        const pad = (n) => (n < 10 ? "0" + n : "" + n);
        return (
            d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
            " " + pad(d.getHours()) + ":" + pad(d.getMinutes())
        );
    }

    function sortedModels(provider) {
        const query = searchEditor.Text().trim().toLowerCase();
        let models = (provider.models || []).filter(
            (m) => !query || m.toLowerCase().indexOf(query) !== -1
        );
        if (prefs().sortByLatency) {
            const all = results();
            const rank = (model) => {
                const r = all[resultKey(provider.id, model)];
                if (r && r.ok) return r.ms;
                if (r) return 1e12;
                return 1e13;
            };
            models = models.slice().sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
        }
        return models;
    }

    function modelRow(provider, model) {
        const key = resultKey(provider.id, model);
        const result = results()[key];
        const isTesting = !!testing[key];
        const tier = result && result.ok ? lib.latencyTier(result.ms) : null;
        const dotColor = isTesting
            ? "accent"
            : result
              ? result.ok
                  ? ui.hex(tier.color)
                  : ui.hex("#ef4444")
              : "surface-4";
        const children = [
            ui.box({ key: "dot", w: 8, h: 8, radius: 4, fill: dotColor }),
            ui.text(model, {
                key: "name",
                size: 12,
                mono: true,
                grow: 1,
                shrink: true,
                truncate: true,
                selectable: true,
                color: provider.enabled ? "text-base" : "text-weaker",
            }),
        ];
        if (isTesting) {
            children.push(ui.loader({ key: "spin", size: 14 }));
            children.push(ui.text("测速中…", { key: "st", size: 12, color: "text-weak" }));
        } else if (result && result.ok) {
            children.push(
                ui.text(lib.formatMs(result.ms), {
                    key: "ms",
                    size: 12,
                    weight: "semibold",
                    tabular: true,
                    color: ui.hex(tier.color),
                })
            );
            children.push(ui.text(tier.label, { key: "tier", size: 11, color: ui.hex(tier.color) }));
        } else if (result) {
            children.push(
                ui.text("失败 " + (result.status || ""), {
                    key: "fail",
                    size: 12,
                    weight: "semibold",
                    color: "status-danger",
                })
            );
            if (result.error) {
                children.push(
                    ui.text(result.error, {
                        key: "err",
                        size: 11,
                        color: "text-weaker",
                        maxW: 260,
                        truncate: true,
                        help: result.error,
                    })
                );
            }
        } else {
            children.push(ui.text("未测", { key: "none", size: 12, color: "text-weaker" }));
        }
        children.push(
            ui.select({
                key: "model-profile-" + key,
                label: "官方客户端模拟（" + model + "）",
                value: (prefs().modelProfiles || {})[key] || "inherit",
                w: 132,
                options: [
                    { value: "inherit", label: "跟随供应商" },
                    { value: "none", label: "不模拟" },
                    { value: "codex-cli", label: "Codex CLI" },
                    { value: "codex-desktop", label: "Codex Desktop" },
                    { value: "claude-code", label: "Claude Code" },
                ],
                onChange: (event) => {
                    const next = Object.assign({}, prefs());
                    const map = Object.assign({}, next.modelProfiles || {});
                    const value = (event && event.value) || "inherit";
                    if (value === "inherit") delete map[key];
                    else map[key] = value;
                    next.modelProfiles = map;
                    prefsStore.Set(next);
                    fire();
                },
            })
        );
        children.push(
            ui.button({
                key: "test",
                text: "测速",
                size: "small",
                variant: "outline",
                disabled: isTesting || !!batch,
                onPress: () => testOne(provider, model),
            })
        );
        if (lib.isBuiltinProvider(provider) || isModelDisabled(provider, model)) {
            const modelDisabled = isModelDisabled(provider, model);
            children.push(
                ui.button({
                    key: "toggle-disabled",
                    text: modelDisabled ? "已禁用" : "禁用",
                    size: "small",
                    variant: modelDisabled ? "danger" : "ghost",
                    onPress: () => toggleModelDisabled(provider, model),
                })
            );
        }
        return ui.row(
            { key: "model-" + model, align: "center", gap: 8, px: 8, py: 5, radius: 6, hover: "surface-hover" },
            children
        );
    }

    function providerCard(provider) {
        const expanded = expandedId === provider.id;
        const models = provider.models || [];
        const keyState = provider.hasKey
            ? "已保存密钥"
            : provider.keyOptional
              ? "无需密钥"
              : "未填密钥";
        const meta =
            (provider.apiType === "responses" ? "Responses 接口" : "OpenAI 兼容") +
            " · " + (provider.baseUrl || "未设置接口地址") + " · " + keyState +
            " · " + models.length + " 个模型" +
            (provider.proxy ? " · 代理 " + provider.proxy : "") +
            (provider.fetchedAt ? " · 获取于 " + formatTime(provider.fetchedAt) : "");

        const children = [
            ui.row(
                {
                    key: "head",
                    align: "center",
                    gap: 8,
                    hover: "surface-hover",
                    radius: 6,
                    px: 4,
                    py: 2,
                    onPress: () => {
                        expandedId = expanded ? null : provider.id;
                        fire();
                    },
                },
                [
                ui.text(provider.name, {
                    key: "name",
                    size: 14,
                    weight: "semibold",
                    color: provider.enabled ? "text-strong" : "text-weaker",
                    truncate: true,
                    shrink: true,
                }),
                ui.badge({ key: "type", text: provider.apiType === "responses" ? "Responses" : "Chat" }),
                ...(lib.isBuiltinProvider(provider)
                    ? [ui.badge({ key: "builtin", text: "自带·不同步" })]
                    : []),
                ui.spacer({ key: "sp", grow: 1 }),
                ui.switch({
                    key: "enabled",
                    label: "启用 " + provider.name,
                    checked: !!provider.enabled,
                    onChange: (event) => {
                        const list = providers().slice();
                        const target = list.find((p) => p.id === provider.id);
                        if (target) target.enabled = !!(event && event.checked);
                        saveProviders(list);
                    },
                }),
                ]
            ),
            ui.text(meta, { key: "meta", size: 12, color: "text-weak", truncate: true, selectable: true }),
        ];
        if (provider.fetchError) {
            children.push(
                ui.text("获取模型失败：" + provider.fetchError, {
                    key: "ferr",
                    size: 12,
                    color: "status-danger",
                    wrap: true,
                })
            );
        }
        children.push(
            ui.row({ key: "actions", gap: 8, wrap: true, align: "center" }, [
                ui.button({
                    key: "fetch",
                    text: "获取模型",
                    size: "small",
                    variant: "outline",
                    loading: !!fetching[provider.id],
                    onPress: () => fetchModels(provider),
                }),
                ui.button({
                    key: "batch",
                    text: "批量测速",
                    size: "small",
                    variant: "outline",
                    disabled: !models.length || !!batch,
                    onPress: () => runBatch(batchItems([provider]), provider.name + " 批量测速"),
                }),
                ui.button({
                    key: "disable-failed",
                    text: "禁用失败模型",
                    size: "small",
                    variant: "ghost",
                    onPress: () => disableFailedModels(provider),
                }),
                ui.button({
                    key: "toggle",
                    text: expanded ? "收起模型" : "展开模型",
                    size: "small",
                    variant: "ghost",
                    disabled: !models.length,
                    onPress: () => {
                        expandedId = expanded ? null : provider.id;
                        fire();
                    },
                }),
                ui.spacer({ key: "sp2", grow: 1 }),
                ui.text("模拟客户端", { key: "cpl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "client-profile-" + provider.id,
                    label: "模拟客户端（" + provider.name + "，批量设置全部模型）",
                    value: provider.clientProfile || "",
                    w: 170,
                    options: lib.CLIENT_PROFILES,
                    onChange: (event) => {
                        const value = (event && event.value) || "";
                        const list = providers().slice();
                        const target = list.find((p) => p.id === provider.id);
                        if (target) target.clientProfile = value;
                        saveProviders(list);
                        const next = Object.assign({}, prefs());
                        const map = Object.assign({}, next.modelProfiles || {});
                        for (const key of Object.keys(map)) {
                            if (key.indexOf(provider.id + "/") === 0) delete map[key];
                        }
                        next.modelProfiles = map;
                        prefsStore.Set(next);
                        fire();
                        Toast.Info(
                            provider.name + " 模拟客户端已批量设置",
                            "全部模型的测速与同步调用都按此身份；单个模型仍可在模型行单独改。"
                        );
                    },
                }),
                ...([
                          ui.button({
                              key: "toggle-provider-disabled",
                              text: disabledProviders()[provider.id] ? "已禁用供应商" : "禁用供应商",
                              size: "small",
                              variant: disabledProviders()[provider.id] ? "danger" : "ghost",
                              onPress: () => toggleProviderDisabled(provider),
                          }),
                      ]),
                ui.button({
                    key: "edit",
                    text: "编辑",
                    size: "small",
                    variant: "ghost",
                    onPress: () => openForm(provider),
                }),
                ui.button({
                    key: "del",
                    text: "删除",
                    size: "small",
                    variant: "ghost",
                    onPress: () => deleteProvider(provider),
                }),
            ])
        );

        if (expanded && models.length) {
            const visible = sortedModels(provider);
            const rows = visible.slice(0, MAX_ROWS).map((model) => modelRow(provider, model));
            children.push(ui.divider({ key: "div" }));
            children.push(
                ui.row({ key: "tools", gap: 8, align: "center", wrap: true }, [
                    ui.field({
                        key: "search",
                        editor: searchEditor,
                        placeholder: "搜索模型…",
                        label: "搜索模型",
                        size: "small",
                        w: 220,
                    }),
                    ui.checkbox({
                        key: "sort",
                        text: "按延迟排序",
                        checked: !!prefs().sortByLatency,
                        onChange: (event) => {
                            const next = Object.assign({}, prefs());
                            next.sortByLatency = !!(event && event.checked);
                            prefsStore.Set(next);
                            fire();
                        },
                    }),
                    ui.text("并发", { key: "cl", size: 12, color: "text-weak" }),
                    ui.select({
                        key: "conc",
                        label: "批量测速并发数",
                        value: String(prefs().concurrency || 4),
                        w: 72,
                        options: [
                            { value: "1", label: "1" },
                            { value: "2", label: "2" },
                            { value: "4", label: "4" },
                            { value: "8", label: "8" },
                        ],
                        onChange: (event) => {
                            const next = Object.assign({}, prefs());
                            next.concurrency = parseInt(event && event.value, 10) || 4;
                            prefsStore.Set(next);
                            fire();
                        },
                    }),
                    ui.text("共 " + visible.length + " 个", { key: "count", size: 12, color: "text-weaker" }),
                ])
            );
            children.push(ui.col({ key: "models", gap: 2 }, rows));
            if (visible.length > MAX_ROWS) {
                children.push(
                    ui.text("只显示前 " + MAX_ROWS + " 个，用搜索缩小范围（批量测速仍测全部）。", {
                        key: "more",
                        size: 12,
                        color: "text-weaker",
                    })
                );
            }
        }

        if (editing && editing.id === provider.id) children.push(formCard());

        return ui.col(
            {
                key: "provider-" + provider.id,
                gap: 8,
                pad: 12,
                radius: 10,
                fill: "surface-1",
                border: "border-weak",
                opacity: provider.enabled ? 1 : 0.65,
            },
            children
        );
    }

    function formCard() {
        const isEdit = !!(editing && editing.id);
        const current = isEdit ? providers().find((p) => p.id === editing.id) : null;
        const field = (key, label, editor, placeholder, extra) =>
            ui.col({ key, gap: 4 }, [
                ui.text(label, { key: "l", size: 12, color: "text-weak" }),
                ui.field(Object.assign(
                    { key: "f", editor, placeholder, label, w: "full", dir: "ltr" },
                    extra || {}
                )),
            ]);
        const children = [
            ui.text(isEdit ? "编辑服务商" : "添加服务商", {
                key: "title",
                size: 14,
                weight: "semibold",
                color: "text-strong",
            }),
            field("name", "名称", nameEditor, "例如 NVIDIA(TKA)"),
            field("url", "接口地址（Base URL）", urlEditor, "https://integrate.api.nvidia.com/v1", { mono: true }),
            field(
                "proxy",
                "代理（可选，测速与获取模型时使用）",
                proxyEditor,
                "http://127.0.0.1:7890 或 socks5://127.0.0.1:1080，留空不用代理",
                { mono: true }
            ),
            field(
                "key",
                current && current.hasKey ? "API 密钥（已保存，留空不改）" : "API 密钥",
                keyEditor,
                Secrets.Available() ? "存入系统钥匙串，不写入插件数据" : "当前系统无可用钥匙串，密钥将无法保存",
                { secure: true, mono: true }
            ),
            ui.row({ key: "opts", gap: 12, align: "center", wrap: true }, [
                ui.text("接口类型", { key: "tl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "type",
                    label: "接口类型",
                    value: formApiType,
                    w: 190,
                    options: [
                        { value: "chat", label: "OpenAI 兼容（Chat）" },
                        { value: "responses", label: "Responses 接口" },
                    ],
                    onChange: (event) => {
                        formApiType = event && event.value === "responses" ? "responses" : "chat";
                        fire();
                    },
                }),
                ui.text("官方客户端模拟", { key: "cpl", size: 12, color: "text-weak" }),
                ui.select({
                    key: "form-client-profile",
                    label: "官方客户端模拟",
                    value: formClientProfile,
                    w: 190,
                    options: lib.CLIENT_PROFILES,
                    onChange: (event) => {
                        formClientProfile = (event && event.value) || "";
                        fire();
                    },
                }),
                ui.checkbox({
                    key: "optional",
                    text: "无需密钥",
                    checked: formKeyOptional,
                    onChange: (event) => {
                        formKeyOptional = !!(event && event.checked);
                        fire();
                    },
                }),
                current && current.hasKey
                    ? ui.checkbox({
                          key: "clear",
                          text: "清除已保存密钥",
                          checked: formClearKey,
                          onChange: (event) => {
                              formClearKey = !!(event && event.checked);
                              fire();
                          },
                      })
                    : ui.spacer({ key: "none", w: 1 }),
            ]),
            ui.row({ key: "btns", gap: 8 }, [
                ui.button({ key: "save", text: "保存", variant: "primary", onPress: () => saveForm() }),
                ui.button({
                    key: "cancel",
                    text: "取消",
                    variant: "ghost",
                    onPress: () => {
                        editing = null;
                        keyEditor.SetText("");
                        fire();
                    },
                }),
            ]),
        ];
        return ui.col(
            { key: "form", gap: 10, pad: 12, radius: 10, fill: "surface-1", border: "border-base" },
            children
        );
    }

    function importCard() {
        return ui.col(
            { key: "import", gap: 10, pad: 12, radius: 10, fill: "surface-1", border: "border-base" },
            [
                ui.text("导入服务商 JSON", { key: "t", size: 14, weight: "semibold", color: "text-strong" }),
                ui.text(
                    '支持数组 [{ "name": "...", "baseUrl": "https://.../v1", "apiKey": "...", "apiType": "chat" }]、opencode.json 的 provider 结构，或 opencode 的 auth.json（自带供应商的密钥在那里）。密钥会存入系统钥匙串。',
                    { key: "d", size: 12, color: "text-weak", wrap: true }
                ),
                ui.field({
                    key: "f",
                    editor: importEditor,
                    label: "导入 JSON",
                    placeholder: "粘贴 JSON…",
                    multiline: true,
                    mono: true,
                    w: "full",
                    h: 120,
                }),
                ui.row({ key: "btns", gap: 8 }, [
                    ui.button({
                        key: "go",
                        text: "导入",
                        variant: "primary",
                        onPress: async () => {
                            try {
                                const entries = parseImport(importEditor.Text());
                                if (!entries.length) throw new Error("没有解析到服务商");
                                await addProviders(entries, "导入");
                                importEditor.SetText("");
                                showImport = false;
                                fire();
                            } catch (e) {
                                Toast.Error("导入失败", String(e && e.message ? e.message : e));
                            }
                        },
                    }),
                    ui.button({
                        key: "cancel",
                        text: "取消",
                        variant: "ghost",
                        onPress: () => {
                            showImport = false;
                            fire();
                        },
                    }),
                ]),
            ]
        );
    }

    function versionNewer(latest, current) {
        const a = String(latest).replace(/^v/, "").split(".").map(Number);
        const b = String(current).replace(/^v/, "").split(".").map(Number);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return false;
    }

    async function checkUpdate() {
        const repo = repoEditor.Text().trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
            Toast.Error("仓库格式不对", "填 owner/repo，例如 kjj/model-manager");
            return;
        }
        const next = Object.assign({}, prefs());
        next.updateRepo = repo;
        prefsStore.Set(next);
        Toast.Info("正在检查更新…", repo);
        const res = await Http.FetchAsync({
            url: "https://api.github.com/repos/" + repo + "/releases/latest",
            method: "GET",
            headers: { "User-Agent": "model-manager/" + VERSION, Accept: "application/vnd.github+json" },
            timeout: 30,
        });
        if (!res.ok || !res.json) {
            Toast.Error("检查更新失败", lib.errorMessage(res));
            return;
        }
        const tag = res.json.tag_name || "";
        const asset = (res.json.assets || []).find((a) => /\.zip$/i.test(a.name || ""));
        if (!versionNewer(tag, VERSION)) {
            Toast.Success("已是最新版本", "当前 " + VERSION + "，仓库最新 " + tag);
            return;
        }
        if (!asset) {
            Toast.Error("最新 Release 里没有 zip 附件", tag);
            return;
        }
        const ok = await Dialog.ConfirmAsync({
            title: "发现新版本 " + tag,
            body:
                "当前 " + VERSION + "。下载 " + asset.name +
                " 并覆盖插件目录？更新后需重启 Rune 或重新加载插件，并重新确认启用。",
            confirmLabel: "下载并更新",
        });
        if (!ok) return;
        const url = mirror + "https://github.com/" + repo + "/archive/refs/heads/main.zip";
        const windows = App.Platform === "windows";
        const spec = windows
            ? {
                  program: "powershell",
                  args: [
                      "-NoProfile",
                      "-Command",
                      "$ErrorActionPreference='Stop';" +
                          "$zip=Join-Path $env:TEMP 'model-manager-update.zip';" +
                          "$dir=Join-Path $env:TEMP 'model-manager-update';" +
                          "Invoke-WebRequest -Uri '" + url + "' -OutFile $zip;" +
                          "if (Test-Path $dir) { Remove-Item $dir -Recurse -Force };" +
                          "Expand-Archive -Path $zip -DestinationPath $dir -Force;" +
                          "$src=(Get-ChildItem $dir -Recurse -Directory -Filter 'model-manager' | Select-Object -First 1).FullName;" +
                          "if (-not $src) { $src=$dir };" +
                          "$dst=Join-Path $env:APPDATA 'rune-opencode\\plugins\\model-manager';" +
                          "New-Item -ItemType Directory -Force -Path $dst | Out-Null;" +
                          "Copy-Item (Join-Path $src '*') $dst -Recurse -Force;" +
                          "Write-Output 'OK'",
                  ],
                  timeout: 180,
              }
            : {
                  program: "sh",
                  args: [
                      "-c",
                      "set -e; zip=$(mktemp -t mm.zip); dir=$(mktemp -d); " +
                          "curl -fsSL '" + url + "' -o $zip; unzip -oq $zip -d $dir; " +
                          "src=$(find $dir -type d -name model-manager | head -1); [ -n \"$src\" ] || src=$dir; " +
                          "dst=${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode/plugins/model-manager; " +
                          "mkdir -p $dst; cp -r $src/. $dst/; echo OK",
                  ],
                  timeout: 180,
              };
        const out = await Process.RunAsync(spec);
        if (out.ok && String(out.stdout || "").indexOf("OK") >= 0) {
            Toast.Success("已更新到 " + tag, "重启 Rune 或重新加载插件后生效，并重新确认启用。");
        } else {
            Toast.Error("更新失败", String(out.stderr || out.error || out.stdout || "未知错误"));
        }
    }

    function updateCard() {
        if (!repoEditor.Text()) repoEditor.SetText(prefs().updateRepo || "ytjk/opencode-rune-model-manager");
        return ui.col(
            { key: "update", gap: 10, pad: 12, radius: 10, fill: "surface-1", border: "border-base" },
            [
                ui.text("在线更新（当前版本 " + VERSION + "）", {
                    key: "t",
                    size: 14,
                    weight: "semibold",
                    color: "text-strong",
                }),
                ui.text(
                    "填 GitHub 仓库 owner/repo。插件读取仓库 main 分支 model-manager/plugin.toml 的版本号，有新版就下载 main 分支源码包覆盖更新。",
                    { key: "d", size: 12, color: "text-weak", wrap: true }
                ),
                ui.field({
                    key: "repo",
                    editor: repoEditor,
                    placeholder: "owner/model-manager",
                    label: "GitHub 仓库",
                    w: "full",
                    dir: "ltr",
                    mono: true,
                }),
                ui.checkbox({
                    key: "mirror",
                    text: "GitHub 加速（国内访问受限时打开，走 gh-proxy.com 镜像）",
                    checked: !!prefs().updateMirror,
                    onChange: (event) => {
                        const next = Object.assign({}, prefs());
                        next.updateMirror = !!(event && event.checked);
                        prefsStore.Set(next);
                        fire();
                    },
                }),
                ui.row({ key: "btns", gap: 8 }, [
                    ui.button({
                        key: "check",
                        text: "检查并更新",
                        variant: "primary",
                        onPress: () => checkUpdate(),
                    }),
                    ui.button({
                        key: "cancel",
                        text: "关闭",
                        variant: "ghost",
                        onPress: () => {
                            showUpdate = false;
                            fire();
                        },
                    }),
                ]),
            ]
        );
    }

    function buildMain() {
        const list = providers();
        const enabled = list.filter((p) => p.enabled);
        const children = [];

        children.push(
            ui.row({ key: "toolbar", gap: 8, wrap: true, align: "center" }, [
                ui.button({
                    key: "add",
                    text: "添加服务商",
                    variant: "primary",
                    onPress: () => openForm(null),
                }),
                ui.button({
                    key: "from-opencode",
                    text: "从 opencode 获取",
                    variant: "outline",
                    onPress: () => importFromOpencode(),
                }),
                ui.button({
                    key: "fetch-all",
                    text: "全部获取模型",
                    variant: "outline",
                    disabled: !enabled.length,
                    onPress: async () => {
                        for (const provider of enabled) await fetchModels(provider);
                    },
                }),
                batch
                    ? ui.button({
                          key: "stop",
                          text: "停止测速（" + batch.done + "/" + batch.total + "）",
                          variant: "danger",
                          onPress: () => {
                              if (batch) batch.cancel = true;
                              fire();
                          },
                      })
                    : ui.button({
                          key: "test-all",
                          text: "全部测速",
                          variant: "outline",
                          disabled: !enabled.some((p) => (p.models || []).length),
                          onPress: () => runBatch(batchItems(enabled), "全部测速"),
                      }),
                ui.button({
                    key: "import-config",
                    text: "从配置导入",
                    variant: "outline",
                    onPress: () => importFromConfig(),
                }),
                ui.button({
                    key: "import",
                    text: "导入 JSON",
                    variant: "ghost",
                    onPress: () => {
                        showImport = !showImport;
                        fire();
                    },
                }),
                ui.button({
                    key: "disable-failed-all",
                    text: "一键禁用失败模型",
                    variant: "ghost",
                    onPress: () => disableFailedModels(null),
                }),
                ui.button({
                    key: "sync",
                    text: "同步到 opencode",
                    variant: "outline",
                    disabled: !enabled.length,
                    onPress: () => syncToOpencode(),
                }),
                ui.button({
                    key: "update",
                    text: "在线更新",
                    variant: "ghost",
                    onPress: () => {
                        showUpdate = !showUpdate;
                        fire();
                    },
                }),
            ])
        );

        if (batch) {
            children.push(
                ui.row({ key: "progress", gap: 8, align: "center" }, [
                    ui.loader({ key: "spin", size: 14 }),
                    ui.text(
                        batch.label + "：" + batch.done + " / " + batch.total +
                            "（并发 " + (prefs().concurrency || 4) + "）",
                        { key: "t", size: 12, color: "text-weak" }
                    ),
                ])
            );
        }

        children.push(
            ui.text(
                "测速会向每个模型发送一条最小请求（ping），消耗极少额度；延迟颜色：≤0.8s 绿 · ≤2s 黄绿 · ≤5s 黄 · ≤10s 橙 · >10s 红。密钥存系统钥匙串（Windows 凭据管理器 / Linux Secret Service），不写入插件数据。",
                { key: "hint", size: 12, color: "text-weaker", wrap: true }
            )
        );

        if (!Secrets.Available()) {
            children.push(
                ui.col(
                    { key: "warn", pad: 10, radius: 8, fill: "status-warning-bg", gap: 4 },
                    [
                        ui.text("当前系统没有可用的钥匙串，API 密钥将无法保存。", {
                            key: "w1",
                            size: 12,
                            weight: "semibold",
                            color: "status-warning",
                        }),
                        ui.text("Linux 请安装并解锁 gnome-keyring 或 KWallet（Secret Service）后重启 Rune。无需密钥的服务商不受影响。", {
                            key: "w2",
                            size: 12,
                            color: "text-weak",
                            wrap: true,
                        }),
                    ]
                )
            );
        }

        if (editing && !editing.id) children.push(formCard());
        if (showImport) children.push(importCard());
        if (showUpdate) children.push(updateCard());

        if (!list.length) {
            children.push(
                ui.col({ key: "empty", gap: 8, pad: 16, align: "center" }, [
                    ui.text("还没有服务商", { key: "e1", size: 14, weight: "semibold", color: "text-strong" }),
                    ui.text("点「从 opencode 获取」直接拉取 opencode 的供应商和模型列表；或点「添加服务商」手动添加。", {
                        key: "e2",
                        size: 12,
                        color: "text-weak",
                        wrap: true,
                    }),
                ])
            );
        } else {
            for (const provider of list) children.push(providerCard(provider));
        }

        return ui.col({ key: "root", gap: 12, pad: 16, w: "full" }, children);
    }

    function renderMain(view) {
        const version = [
            changed.Version(),
            providersStore.Version(),
            resultsStore.Version(),
            prefsStore.Version(),
            searchEditor.Version(),
            nameEditor.Version(),
            urlEditor.Version(),
            keyEditor.Version(),
            importEditor.Version(),
            view.dark ? "dark" : "light",
        ].join(":");
        return view.Memo("model-manager-main", version, buildMain);
    }

    ctx.AddSettingsPage({
        id: "model-manager",
        title: "模型管理",
        description: "服务商、模型获取与延迟测速",
        icon: "status",
        entries: [
            {
                id: "model-manager",
                title: "模型管理",
                description: "服务商、模型获取与延迟测速",
                keywords: "model provider api key latency speed test 模型 服务商 测速 延迟",
            },
        ],
        render: (view) => renderMain(view),
    });

    ctx.AddPanel({
        id: "main",
        title: "模型管理",
        description: "服务商与模型测速",
        icon: "status",
        render: (view) =>
            ui.col({ key: "panel", scrollY: true, h: "full", w: "full" }, [renderMain(view)]),
    });

    ctx.AddCommand({
        id: "open",
        title: "模型管理：打开",
        description: "打开服务商与模型测速设置页",
        slash: { name: "model-manager" },
        run: () => {
            Layout.OpenSettings("model-manager");
        },
    });

    providersStore.Changed.Connect(() => fire());
    resultsStore.Changed.Connect(() => fire());
    Models.Changed.Connect(() => publishBadges());
    publishBadges();
});
