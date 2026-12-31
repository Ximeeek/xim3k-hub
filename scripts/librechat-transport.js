// Loaded before LibreChat so its normal Axios and SSE clients can call the local AgentStore.
(() => {
  const prefix = "/librechat";
  if (window.parent !== window) {
    const root = window.parent.document.documentElement;
    document.documentElement.dataset.hubVersion = root.dataset.hubVersion;
    let lastActivity = -Infinity;
    const activity = () => {
      if (performance.now() - lastActivity < 10_000) return;
      lastActivity = performance.now();
      window.parent.postMessage({ type: "xim3k-user-activity" }, location.origin);
    };
    for (const event of ["pointerdown", "keydown"]) window.addEventListener(event, activity, true);
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => {
      document.documentElement.dataset.motion = root.dataset.motion ?? (preference.matches ? "reduced" : "full");
    };
    syncMotion();
    const motion = new MutationObserver(syncMotion);
    motion.observe(root, { attributes: true, attributeFilter: ["data-motion"] });
    preference.addEventListener("change", syncMotion);
    window.addEventListener("pagehide", () => {
      motion.disconnect();
      preference.removeEventListener("change", syncMotion);
    }, { once: true });
  }
  // LibreChat expects synchronous draft storage. Only intercept its composer keys in this frame.
  const drafts = window.parent.xim3kDrafts;
  if (drafts) {
    const proto = Storage.prototype;
    const { getItem, setItem, removeItem, key } = proto;
    const length = Object.getOwnPropertyDescriptor(proto, "length").get;
    proto.getItem = function (name) {
      return this === localStorage && drafts.isDraft(name) ? drafts.get(name) : getItem.call(this, name);
    };
    proto.setItem = function (name, value) {
      if (this === localStorage && drafts.isDraft(name)) return drafts.update(name, String(value));
      return setItem.call(this, name, value);
    };
    proto.removeItem = function (name) {
      if (this === localStorage && drafts.isDraft(name)) return drafts.update(name, null);
      return removeItem.call(this, name);
    };
    proto.key = function (i) {
      const count = length.call(this);
      if (this === localStorage && i >= count) return drafts.keys()[i - count] ?? null;
      return key.call(this, i);
    };
    Object.defineProperty(proto, "length", { configurable: true, get() {
      return length.call(this) + (this === localStorage ? drafts.keys().length : 0);
    } });
  }
  // Keep the source on the multipart request, including files renamed by the composer.
  const source = new WeakMap();
  // Explorer paths arrive through Tauri only. Never let a shell drop also
  // become a LibreChat upload or a browser navigation.
  document.addEventListener("drop", event => {
    if (!event.dataTransfer?.files.length && !event.dataTransfer?.types.includes("text/uri-list")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("paste", event => {
    for (const file of event.clipboardData?.files ?? []) source.set(file, "clipboard");
  }, true);
  const append = FormData.prototype.append;
  FormData.prototype.append = function (name, value, ...rest) {
    if (name === "file" && source.has(value)) this.set("provenance", source.get(value));
    return append.call(this, name, value, ...rest);
  };
  const nativeFetch = window.fetch.bind(window);
  const bridge = window.parent !== window ? window.parent.xim3kLibreChatRequest : undefined;
  const localOnly = (request) => {
    const url = new URL(request.url);
    if (url.origin !== location.origin) {
      return Promise.reject(new TypeError("LibreChat is connected only to the local workspace."));
    }
    if (url.pathname === "/health" || url.pathname === `${prefix}/health`) {
      return Promise.resolve(new Response("OK"));
    }
    if (/^(?:\/librechat)?\/api(?:\/|$)/.test(url.pathname)) {
      return bridge ? bridge(request) : Promise.resolve(new Response(null, { status: 503 }));
    }
    return nativeFetch(request);
  };
  window.fetch = (input, init) => localOnly(new Request(input, init));

  class LocalRequest extends EventTarget {
    static UNSENT = 0;
    static OPENED = 1;
    static HEADERS_RECEIVED = 2;
    static LOADING = 3;
    static DONE = 4;

    readyState = LocalRequest.UNSENT;
    responseType = "";
    responseText = "";
    responseURL = "";
    response = null;
    status = 0;
    statusText = "";
    timeout = 0;
    upload = new EventTarget();
    onloadend = null;
    #responseHeaders = new Headers();
    #headers = new Headers();
    #controller;
    #url;
    #method;

    #emit(type, loaded = 0) {
      const event = type === "readystatechange" ? new Event(type) : new ProgressEvent(type, { loaded });
      this.dispatchEvent(event);
      this[`on${type}`]?.(event);
    }

    #state(value) {
      this.readyState = value;
      this.#emit("readystatechange");
    }

    open(method, url, async = true) {
      if (!async) throw new DOMException("The desktop bridge requires asynchronous requests.", "NotSupportedError");
      this.#method = method.toUpperCase();
      this.#url = new URL(url, document.baseURI).href;
      this.#state(LocalRequest.OPENED);
    }

    setRequestHeader(name, value) { this.#headers.append(name, value); }
    getResponseHeader(name) { return this.#responseHeaders.get(name); }
    getAllResponseHeaders() {
      return Array.from(this.#responseHeaders, ([name, value]) => `${name}: ${value}\r\n`).join("");
    }

    send(body = null) {
      if (this.readyState !== LocalRequest.OPENED || this.#controller) {
        throw new DOMException("Request is not open.", "InvalidStateError");
      }
      const controller = new AbortController();
      this.#controller = controller;
      const timer = this.timeout > 0
        ? setTimeout(() => {
            controller.abort();
            this.#finish("timeout");
          }, this.timeout)
        : undefined;
      const withBody = this.#method !== "GET" && this.#method !== "HEAD";
      // Fetch must generate the multipart boundary for the exact body it serializes.
      if (body instanceof FormData) this.#headers.delete("content-type");
      const request = new Request(this.#url, {
        method: this.#method,
        headers: this.#headers,
        body: withBody ? body : null,
        signal: controller.signal,
      });
      void this.#receive(request, controller.signal).finally(() => clearTimeout(timer));
    }

    async #receive(request, signal) {
      try {
        const reply = await localOnly(request);
        if (signal.aborted) return;
        this.status = reply.status;
        this.statusText = reply.statusText;
        this.responseURL = reply.url || request.url;
        this.#responseHeaders = reply.headers;
        this.#state(LocalRequest.HEADERS_RECEIVED);

        if (this.responseType === "blob") {
          this.response = await reply.blob();
        } else if (this.responseType === "arraybuffer") {
          this.response = await reply.arrayBuffer();
        } else if (reply.body) {
          const reader = reply.body.getReader();
          const cancel = () => { void reader.cancel().catch(() => {}); };
          signal.addEventListener("abort", cancel, { once: true });
          try {
            const decoder = new TextDecoder();
            let loaded = 0;
            while (!signal.aborted) {
              const { done, value } = await reader.read();
              if (done || signal.aborted) break;
              loaded += value.byteLength;
              this.responseText += decoder.decode(value, { stream: true });
              this.#state(LocalRequest.LOADING);
              this.#emit("progress", loaded);
            }
            this.responseText += decoder.decode();
          } finally {
            signal.removeEventListener("abort", cancel);
            reader.releaseLock();
          }
          if (this.responseType === "json") {
            try { this.response = JSON.parse(this.responseText); }
            catch { this.response = null; }
          } else {
            this.response = this.responseText;
          }
        }
        if (!signal.aborted) this.#finish("load");
      } catch {
        if (!signal.aborted) this.#finish("error");
      }
    }

    #finish(event) {
      this.#controller = undefined;
      this.#state(LocalRequest.DONE);
      this.#emit(event);
      this.#emit("loadend");
    }

    abort() {
      if (!this.#controller) return;
      this.#controller.abort();
      this.#finish("abort");
    }
  }
  window.XMLHttpRequest = LocalRequest;
  if (location.pathname === `${prefix}/index.html`) {
    const conversation = new URLSearchParams(location.search).get("conversation") || "new";
    history.replaceState(null, "", `${prefix}/c/${encodeURIComponent(conversation)}`);
  }
})();
