from app.services.search.web_search import (
    deduplicate_results,
    fetch_page_text,
    fetch_pages_concurrent,
    web_search,
)

__all__ = [
    "web_search",
    "fetch_page_text",
    "fetch_pages_concurrent",
    "deduplicate_results",
]
