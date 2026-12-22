export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  query: string;
}

export interface SearchBatchResult {
  backend: "tavily" | "brave" | "serper" | "duckduckgo_html";
  hits: WebSearchHit[];
  queries_executed: number;
}

async function searchTavily(query: string, apiKey: string): Promise<WebSearchHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: 4,
        search_depth: "basic",
      }),
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    return (data.results ?? [])
      .filter((r) => r.url && r.title)
      .map((r) => ({
        title: String(r.title).trim(),
        url: String(r.url).trim(),
        snippet: String(r.content ?? "").slice(0, 320).trim(),
        query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function searchBrave(query: string, apiKey: string): Promise<WebSearchHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=4`;
    const res = await fetch(url, {
      headers: {
        accept: "application/json",
        "x-subscription-token": apiKey,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
    return (data.web?.results ?? [])
      .filter((r) => r.url && r.title)
      .map((r) => ({
        title: String(r.title).trim(),
        url: String(r.url).trim(),
        snippet: String(r.description ?? "").slice(0, 320).trim(),
        query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function searchSerper(query: string, apiKey: string): Promise<WebSearchHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({ q: query, num: 4 }),
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      organic?: Array<{ title?: string; link?: string; snippet?: string }>;
    };
    return (data.organic ?? [])
      .filter((r) => r.link && r.title)
      .map((r) => ({
        title: String(r.title).trim(),
        url: String(r.link).trim(),
        snippet: String(r.snippet ?? "").slice(0, 320).trim(),
        query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveDuckDuckGoHref(href: string): string {
  try {
    if (href.startsWith("//")) href = `https:${href}`;
    const u = new URL(href, "https://html.duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return decodeURIComponent(uddg);
    return u.toString();
  } catch {
    return href;
  }
}

async function searchDuckDuckGoHtml(query: string): Promise<WebSearchHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const html = await res.text();
    const hits: WebSearchHit[] = [];

    const titleRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/gi;

    const titles: Array<{ url: string; title: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = titleRe.exec(html)) !== null && titles.length < 4) {
      const resolved = resolveDuckDuckGoHref(m[1] ?? "");
      const title = stripTags(m[2] ?? "");
      if (resolved.startsWith("http") && title) {
        titles.push({ url: resolved, title });
      }
    }

    const snippets: string[] = [];
    while ((m = snippetRe.exec(html)) !== null && snippets.length < 4) {
      snippets.push(stripTags(m[1] ?? m[2] ?? ""));
    }

    for (let i = 0; i < titles.length; i++) {
      hits.push({
        title: titles[i]!.title,
        url: titles[i]!.url,
        snippet: (snippets[i] ?? "").slice(0, 320),
        query,
      });
    }
    return hits;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function runBoundedWebSearches(
  queries: string[],
  opts?: { maxCalls?: number; wallTimeoutMs?: number },
): Promise<SearchBatchResult> {
  const maxCalls = Math.min(6, opts?.maxCalls ?? 6);
  const wallTimeoutMs = opts?.wallTimeoutMs ?? 90_000;
  const deadline = Date.now() + wallTimeoutMs;

  const tavilyKey = process.env.TAVILY_API_KEY;
  const braveKey = process.env.BRAVE_API_KEY;
  const serperKey = process.env.SERPER_API_KEY;
  const backend: SearchBatchResult["backend"] = tavilyKey
    ? "tavily"
    : braveKey
      ? "brave"
      : serperKey
        ? "serper"
        : "duckduckgo_html";

  const seenUrls = new Set<string>();
  const hits: WebSearchHit[] = [];
  let executed = 0;

  for (const query of queries.slice(0, maxCalls)) {
    if (Date.now() >= deadline) break;
    executed += 1;

    let batch: WebSearchHit[] = [];
    if (backend === "tavily" && tavilyKey) {
      batch = await searchTavily(query, tavilyKey);
    } else if (backend === "brave" && braveKey) {
      batch = await searchBrave(query, braveKey);
    } else if (backend === "serper" && serperKey) {
      batch = await searchSerper(query, serperKey);
    } else {
      batch = await searchDuckDuckGoHtml(query);
    }

    for (const h of batch) {
      if (!seenUrls.has(h.url)) {
        seenUrls.add(h.url);
        hits.push(h);
      }
    }
  }

  return { backend, hits, queries_executed: executed };
}
