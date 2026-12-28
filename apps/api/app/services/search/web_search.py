from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
import socket
from typing import Any, Optional
from urllib.parse import urljoin, urlparse, urlunparse

import httpx
from bs4 import BeautifulSoup
from ddgs import DDGS

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36 OmniStudioAI/1.0"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
    "Accept-Language": "en-US,en;q=0.9",
}

_STRIP_TAGS = (
    "script",
    "style",
    "nav",
    "footer",
    "header",
    "aside",
    "noscript",
    "svg",
    "form",
    "iframe",
    "button",
    "canvas",
)


def _normalize_domain(value: str) -> str:
    raw = (value or "").strip().lower()
    if "://" in raw:
        parsed = urlparse(raw)
        host = parsed.hostname or ""
    else:
        host = raw.split("/", 1)[0].split(":", 1)[0]
    if host.startswith("www."):
        host = host[4:]
    return host


def _canonical_url(url: str) -> str:
    try:
        parsed = urlparse((url or "").strip())
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return ""
        netloc = parsed.netloc.lower()
        path = parsed.path.rstrip("/") or ""
        return urlunparse((parsed.scheme.lower(), netloc, path, "", parsed.query, ""))
    except Exception:
        return ""


def _domain_matches(host: str, domain_filter: str) -> bool:
    h = _normalize_domain(host)
    d = _normalize_domain(domain_filter)
    if not h or not d:
        return False
    return h == d or h.endswith("." + d)


def _matches_domain_filters(
    url: str,
    include_domains: Optional[list[str]] = None,
    exclude_domains: Optional[list[str]] = None,
) -> bool:
    host = urlparse(url).hostname or ""
    if not host:
        return False
    if include_domains:
        cleaned_inc = [d for d in include_domains if d and d.strip()]
        if cleaned_inc and not any(_domain_matches(host, d) for d in cleaned_inc):
            return False
    if exclude_domains:
        cleaned_exc = [d for d in exclude_domains if d and d.strip()]
        if cleaned_exc and any(_domain_matches(host, d) for d in cleaned_exc):
            return False
    return True


def deduplicate_results(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for item in results:
        canon = _canonical_url(str(item.get("url", "")))
        if not canon or canon in seen:
            continue
        seen.add(canon)
        out.append(item)
    return out


def _normalize_result(
    title: str,
    url: str,
    snippet: str,
    engine: str,
) -> Optional[dict[str, Any]]:
    clean_url = (url or "").strip()
    parsed = urlparse(clean_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    domain = _normalize_domain(clean_url)
    return {
        "title": (title or domain or clean_url).strip(),
        "url": clean_url,
        "snippet": re.sub(r"\s+", " ", (snippet or "")).strip(),
        "domain": domain,
        "engine": engine,
    }


def _sync_ddgs_search(
    query: str,
    max_results: int,
    region: str = "us-en",
    safesearch: str = "moderate",
    timelimit: Optional[str] = None,
) -> list[dict[str, Any]]:
    last_err: Optional[Exception] = None
    for backend in ("auto", "startpage", "yahoo", "mojeek"):
        try:
            with DDGS() as ddgs:
                kwargs: dict[str, Any] = {
                    "region": region,
                    "safesearch": safesearch,
                    "max_results": max_results,
                    "backend": backend,
                }
                if timelimit:
                    kwargs["timelimit"] = timelimit
                raw = list(ddgs.text(query, **kwargs) or [])
            results: list[dict[str, Any]] = []
            for entry in raw:
                if not isinstance(entry, dict):
                    continue
                norm = _normalize_result(
                    title=str(entry.get("title") or ""),
                    url=str(entry.get("href") or entry.get("url") or ""),
                    snippet=str(entry.get("body") or entry.get("snippet") or ""),
                    engine="duckduckgo",
                )
                if norm:
                    results.append(norm)
            if results:
                return results
        except Exception as exc:
            last_err = exc
            continue
    if last_err is not None:
        raise last_err
    return []


async def _search_searxng(
    query: str,
    max_results: int,
    searxng_url: str,
    timeout: float = 12.0,
) -> list[dict[str, Any]]:
    endpoint = searxng_url.rstrip("/") + "/search"
    async with httpx.AsyncClient(timeout=timeout, headers=_DEFAULT_HEADERS) as client:
        resp = await client.get(endpoint, params={"q": query, "format": "json"})
        resp.raise_for_status()
        payload = resp.json()
    results: list[dict[str, Any]] = []
    for entry in (payload.get("results") or [])[: max_results * 2]:
        norm = _normalize_result(
            title=str(entry.get("title") or ""),
            url=str(entry.get("url") or ""),
            snippet=str(entry.get("content") or entry.get("snippet") or ""),
            engine="searxng",
        )
        if norm:
            results.append(norm)
    return results


async def _search_tavily(
    query: str,
    max_results: int,
    api_key: str,
    include_domains: Optional[list[str]] = None,
    exclude_domains: Optional[list[str]] = None,
    timeout: float = 15.0,
) -> list[dict[str, Any]]:
    body: dict[str, Any] = {
        "api_key": api_key,
        "query": query,
        "max_results": max(1, min(max_results, 20)),
        "search_depth": "basic",
    }
    if include_domains:
        body["include_domains"] = include_domains
    if exclude_domains:
        body["exclude_domains"] = exclude_domains
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post("https://api.tavily.com/search", json=body)
        resp.raise_for_status()
        payload = resp.json()
    results: list[dict[str, Any]] = []
    for entry in payload.get("results") or []:
        norm = _normalize_result(
            title=str(entry.get("title") or ""),
            url=str(entry.get("url") or ""),
            snippet=str(entry.get("content") or ""),
            engine="tavily",
        )
        if norm:
            results.append(norm)
    return results


async def _search_brave(
    query: str,
    max_results: int,
    api_key: str,
    timeout: float = 12.0,
) -> list[dict[str, Any]]:
    headers = {
        "Accept": "application/json",
        "X-Subscription-Token": api_key,
    }
    async with httpx.AsyncClient(timeout=timeout, headers=headers) as client:
        resp = await client.get(
            "https://api.search.brave.com/res/v1/web/search",
            params={"q": query, "count": max(1, min(max_results, 20))},
        )
        resp.raise_for_status()
        payload = resp.json()
    results: list[dict[str, Any]] = []
    for entry in (payload.get("web") or {}).get("results") or []:
        norm = _normalize_result(
            title=str(entry.get("title") or ""),
            url=str(entry.get("url") or ""),
            snippet=str(entry.get("description") or ""),
            engine="brave",
        )
        if norm:
            results.append(norm)
    return results


async def web_search(
    query: str,
    max_results: int = 6,
    region: str = "us-en",
    safesearch: str = "moderate",
    timelimit: Optional[str] = None,
    include_domains: Optional[list[str]] = None,
    exclude_domains: Optional[list[str]] = None,
) -> list[dict[str, Any]]:
    """Run web search using configured engine (SearXNG/Tavily/Brave/DuckDuckGo) with fallback."""
    clean_query = (query or "").strip()
    if not clean_query:
        return []

    effective_query = clean_query
    if include_domains:
        cleaned_inc = [_normalize_domain(d) for d in include_domains if _normalize_domain(d)]
        if len(cleaned_inc) == 1 and "site:" not in clean_query.lower():
            effective_query = f"site:{cleaned_inc[0]} {clean_query}"
        elif 1 < len(cleaned_inc) <= 3 and "site:" not in clean_query.lower():
            clause = " OR ".join(f"site:{d}" for d in cleaned_inc)
            effective_query = f"({clause}) {clean_query}"

    fetch_count = max_results * 2 if (include_domains or exclude_domains) else max_results
    settings = get_settings()
    preferred = (settings.search_engine or "duckduckgo").strip().lower()

    backends: list[str] = []
    if preferred == "tavily" and settings.tavily_api_key:
        backends.append("tavily")
    elif preferred == "brave" and settings.brave_search_api_key:
        backends.append("brave")
    elif preferred == "searxng" and settings.searxng_url:
        backends.append("searxng")

    # Add any other configured providers before/alongside ddgs fallback
    if settings.searxng_url and "searxng" not in backends:
        backends.append("searxng")
    if settings.tavily_api_key and "tavily" not in backends:
        backends.append("tavily")
    if settings.brave_search_api_key and "brave" not in backends:
        backends.append("brave")
    backends.append("duckduckgo")

    raw_results: list[dict[str, Any]] = []
    for backend in backends:
        try:
            if backend == "searxng":
                raw_results = await _search_searxng(effective_query, fetch_count, settings.searxng_url)
            elif backend == "tavily":
                raw_results = await _search_tavily(
                    clean_query,
                    fetch_count,
                    settings.tavily_api_key,
                    include_domains=include_domains,
                    exclude_domains=exclude_domains,
                )
            elif backend == "brave":
                raw_results = await _search_brave(effective_query, fetch_count, settings.brave_search_api_key)
            else:
                raw_results = await asyncio.to_thread(
                    _sync_ddgs_search,
                    effective_query,
                    fetch_count,
                    region,
                    safesearch,
                    timelimit,
                )
            if raw_results:
                break
        except Exception as exc:
            logger.warning("Search backend %s failed for query %r: %s", backend, clean_query, exc)
            continue

    filtered = [
        item
        for item in raw_results
        if _matches_domain_filters(item["url"], include_domains, exclude_domains)
    ]
    return deduplicate_results(filtered)[:max_results]


def _is_safe_public_url(url: str) -> bool:
    """Reject non-HTTP(S) schemes and loopback/private/link-local hosts."""
    parsed = urlparse((url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    host = parsed.hostname.strip().lower()
    if host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(".local"):
        return False
    try:
        ip = ipaddress.ip_address(host)
        return not (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved)
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
        for info in infos:
            addr = info[4][0]
            ip = ipaddress.ip_address(addr)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved:
                return False
    except OSError:
        # Let httpx surface DNS failure naturally
        return True
    return True


def _truncate_cleanly(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    cutoff = text.rfind(". ", 0, max_chars)
    if cutoff < int(max_chars * 0.6):
        cutoff = text.rfind(" ", 0, max_chars)
    if cutoff <= 0:
        cutoff = max_chars
    return text[:cutoff].rstrip() + "..."


def _extract_html_text(html: str, max_chars: int) -> tuple[str, str]:
    soup = BeautifulSoup(html, "html.parser")
    title = ""
    if soup.title and soup.title.string:
        title = re.sub(r"\s+", " ", soup.title.string).strip()

    for tag in soup(_STRIP_TAGS):
        tag.decompose()

    main = soup.find("article") or soup.find("main") or soup.body or soup
    text = main.get_text(separator="\n", strip=True)
    lines = [re.sub(r"\s+", " ", line).strip() for line in text.splitlines()]
    lines = [line for line in lines if len(line) >= 2]
    cleaned = "\n".join(lines)

    # If <article>/<main> was sparse, fall back to full body text
    if len(cleaned) < 200 and soup.body and main is not soup.body:
        text = soup.body.get_text(separator="\n", strip=True)
        lines = [re.sub(r"\s+", " ", line).strip() for line in text.splitlines()]
        cleaned = "\n".join(line for line in lines if len(line) >= 2)

    return title, _truncate_cleanly(cleaned, max_chars)


async def fetch_page_text(
    url: str,
    max_chars: int = 8000,
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Fetch a web page asynchronously and extract clean readable text."""
    clean_url = (url or "").strip()
    is_safe = await asyncio.to_thread(_is_safe_public_url, clean_url)
    if not is_safe:
        return {
            "url": clean_url,
            "title": "",
            "text": "",
            "char_count": 0,
            "ok": False,
            "error": "Blocked or invalid URL",
        }

    try:
        current_url = clean_url
        async with httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            headers=_DEFAULT_HEADERS,
        ) as client:
            resp: Optional[httpx.Response] = None
            for _ in range(5):
                resp = await client.get(current_url)
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location:
                        break
                    next_url = urljoin(current_url, location)
                    if not await asyncio.to_thread(_is_safe_public_url, next_url):
                        return {
                            "url": clean_url,
                            "title": "",
                            "text": "",
                            "char_count": 0,
                            "ok": False,
                            "error": "Redirect target blocked",
                        }
                    current_url = next_url
                    continue
                break

        if resp is None:
            return {"url": clean_url, "title": "", "text": "", "char_count": 0, "ok": False, "error": "No response"}
        resp.raise_for_status()

        content_type = (resp.headers.get("content-type") or "").lower()
        # Cap bytes decoded to avoid huge payloads
        raw_bytes = resp.content[: 2 * 1024 * 1024]
        encoding = resp.encoding or "utf-8"

        if "html" in content_type or "xml" in content_type or not content_type:
            html = raw_bytes.decode(encoding, errors="replace")
            title, text = await asyncio.to_thread(_extract_html_text, html, max_chars)
        elif "text/plain" in content_type or "text/markdown" in content_type or "application/json" in content_type:
            decoded = raw_bytes.decode(encoding, errors="replace")
            title = urlparse(current_url).hostname or current_url
            text = _truncate_cleanly(re.sub(r"\n{3,}", "\n\n", decoded).strip(), max_chars)
        else:
            return {
                "url": current_url,
                "title": "",
                "text": "",
                "char_count": 0,
                "ok": False,
                "error": f"Unsupported content type: {content_type}",
            }

        return {
            "url": current_url,
            "title": title,
            "text": text,
            "char_count": len(text),
            "ok": bool(text),
            "error": "" if text else "No readable text found",
        }
    except Exception as exc:
        logger.debug("Page fetch failed for %s: %s", clean_url, exc)
        return {
            "url": clean_url,
            "title": "",
            "text": "",
            "char_count": 0,
            "ok": False,
            "error": str(exc)[:240],
        }


async def fetch_pages_concurrent(
    urls: list[str],
    max_chars: int = 6000,
    concurrency: int = 4,
    timeout: float = 12.0,
) -> list[dict[str, Any]]:
    sem = asyncio.Semaphore(max(1, concurrency))

    async def _one(u: str) -> dict[str, Any]:
        async with sem:
            return await fetch_page_text(u, max_chars=max_chars, timeout=timeout)

    if not urls:
        return []
    return list(await asyncio.gather(*(_one(u) for u in urls), return_exceptions=False))
