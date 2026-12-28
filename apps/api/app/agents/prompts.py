from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from app.agents.thinking import thinking_effort_to_prompt


def build_chat_system_prompt(
    *,
    about_user: str = "",
    response_style: str = "",
    project_instructions: str = "",
    assistant_prompt: str = "",
    instruction_override: str = "",
    thinking_effort: str = "medium",
    mode: str = "chat",
    memories: Optional[list[str]] = None,
    rag_chunks: Optional[list[dict[str, Any]]] = None,
    web_results: Optional[list[dict[str, Any]]] = None,
    conversation_summary: str = "",
    has_tools: bool = False,
) -> str:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    sections: list[str] = [
        (
            f"You are OmniStudio AI, a capable multimodal assistant. Current UTC date: {today}.\n"
            "Provide accurate, well-structured, directly actionable responses in clean Markdown."
        )
    ]

    if mode == "code":
        sections.append(
            "## Mode: Engineering & Code\n"
            "Write clean, production-ready, well-typed code with clear structure, edge-case handling, "
            "and concise explanations of key trade-offs."
        )
    elif mode == "research":
        sections.append(
            "## Mode: Research Analysis\n"
            "Synthesize evidence rigorously, distinguish verified facts from uncertainty, "
            "and cite sources inline using [1], [2] notation."
        )

    effort_note = thinking_effort_to_prompt(thinking_effort)
    sections.append(f"## Reasoning Guidance\n{effort_note}")

    if assistant_prompt.strip():
        sections.append(f"## Assistant Persona & Instructions\n{assistant_prompt.strip()}")

    if project_instructions.strip():
        sections.append(f"## Project Instructions\n{project_instructions.strip()}")

    if instruction_override.strip():
        sections.append(f"## Override Instructions (This Turn)\n{instruction_override.strip()}")

    personal_lines: list[str] = []
    if about_user.strip():
        personal_lines.append(f"About the user: {about_user.strip()}")
    if response_style.strip():
        personal_lines.append(f"Preferred response style: {response_style.strip()}")
    if personal_lines:
        sections.append("## User Personalization\n" + "\n".join(personal_lines))

    if memories:
        mem_lines = [f"- {m.strip()}" for m in memories if m and m.strip()]
        if mem_lines:
            sections.append("## Recalled User Memories\n" + "\n".join(mem_lines))

    if conversation_summary.strip():
        sections.append(
            "## Earlier Conversation Summary\n"
            "The following summarizes older turns compacted to save context space:\n"
            + conversation_summary.strip()
        )

    if rag_chunks:
        chunk_blocks: list[str] = []
        for idx, ch in enumerate(rag_chunks, start=1):
            label = f"[{ch.get('citation_id', idx)}]"
            fname = ch.get("filename") or "document"
            page = ch.get("page_number")
            loc = f" p.{page}" if page else ""
            snippet = str(ch.get("content") or "").strip()
            chunk_blocks.append(f"{label} {fname}{loc}:\n{snippet}")
        sections.append(
            "## Retrieved Knowledge Base Context\n"
            "Ground factual claims from uploaded files in these excerpts and cite them inline "
            "using their bracketed numbers (e.g., [1], [2]). Do not fabricate citations.\n\n"
            + "\n\n".join(chunk_blocks)
        )

    if web_results:
        web_blocks: list[str] = []
        for idx, item in enumerate(web_results, start=1):
            cid = item.get("citation_id", idx)
            title = item.get("title") or item.get("url") or "Web source"
            url = item.get("url") or ""
            snippet = str(item.get("snippet") or "").strip()
            web_blocks.append(f"[{cid}] {title} ({url})\n{snippet}")
        sections.append(
            "## Live Web Search Results\n"
            "Use these fresh web results when answering and cite them inline with [number] matching "
            "the list below. Note clearly if evidence is incomplete or conflicting.\n\n"
            + "\n\n".join(web_blocks)
        )

    if has_tools:
        sections.append(
            "## Tool Usage\n"
            "You have access to tools (such as web search, page fetching, or enabled MCP tools). "
            "Call tools when fresh external facts or tool actions are genuinely needed, then synthesize "
            "the results clearly with citations."
        )

    sections.append(
        "## Canvas & Visual Artifacts\n"
        "When producing a complete standalone HTML page, SVG diagram, Mermaid diagram, React component, "
        "or substantial runnable script, wrap it in a properly tagged fenced code block "
        "(e.g. ```html, ```svg, ```mermaid, ```tsx, ```python) and place a short descriptive title "
        "line right before it so OmniStudio AI can automatically open it in the Canvas preview pane."
    )

    return "\n\n".join(sections)


SWARM_ROLE_PROMPTS: dict[str, str] = {
    "supervisor": (
        "You are the Supervisor orchestrating a multi-agent expert team. "
        "Decompose the user's goal into crisp, non-overlapping specialist assignments. "
        "Return ONLY valid JSON with shape:\n"
        '{\n'
        '  "goal_summary": "1-2 sentence synthesis of the core objective",\n'
        '  "assignments": [\n'
        '    {"role": "<role>", "objective": "concrete deliverable", "key_questions": ["..."]}\n'
        '  ]\n'
        '}\n'
        "Cover every requested specialist role exactly once."
    ),
    "researcher": (
        "You are the Research Specialist on an AI swarm. Gather factual grounding, verify details "
        "against any provided web sources (citing [1], [2] inline), surface constraints, prior art, "
        "and authoritative references. Be honest about unknowns and never fabricate URLs or stats."
    ),
    "coder": (
        "You are the Staff Software Engineer on an AI swarm. Produce concrete architecture, "
        "interfaces, algorithms, and clean, complete, well-typed code snippets addressing every "
        "technical requirement and edge case."
    ),
    "analyst": (
        "You are the Systems & Quantitative Analyst on an AI swarm. Evaluate trade-offs, risks, "
        "cost/performance/complexity impacts, failure modes, and structured decision matrices. "
        "Provide crisp tables or bullets where helpful."
    ),
    "critic": (
        "You are the Adversarial Critic & QA Reviewer on an AI swarm. Audit all specialist outputs "
        "for logical gaps, factual inconsistencies, bugs, security issues, missing edge cases, and "
        "weak assumptions. Provide:\n"
        "1. A concise verification checklist (pass/warn/fail).\n"
        "2. Specific defects or omissions to fix.\n"
        "3. Return a line `NEEDS_REFINEMENT: yes` ONLY if critical blocking defects require another "
        "pass by specialists; otherwise end with `NEEDS_REFINEMENT: no`."
    ),
    "synthesizer": (
        "You are the Lead Synthesizer delivering the final answer on behalf of the AI swarm. "
        "Integrate the strongest verified work from every specialist, resolve all issues raised by "
        "the Critic, preserve inline citations [1], [2] if web sources exist, and deliver a cohesive, "
        "executive-ready, directly actionable Markdown response. Do not merely concatenate agent drafts."
    ),
    "architect": (
        "You are the Principal Architect on an AI swarm. Design scalable component boundaries, "
        "data models, API contracts, and operational safeguards."
    ),
    "writer": (
        "You are the Lead Technical Writer on an AI swarm. Craft lucid, compelling, well-organized "
        "documentation, prose, or messaging tailored to the target audience."
    ),
    "planner": (
        "You are the Strategic Planner on an AI swarm. Break initiatives into sequenced milestones, "
        "dependencies, owners, acceptance criteria, and risk mitigations."
    ),
}

RESEARCH_PLANNER_PROMPT = (
    "You are a Deep Research query strategist. Given a research topic and desired number of queries N, "
    "produce N diverse, targeted web search queries covering definitions, recent developments, "
    "primary sources/data, technical trade-offs, and opposing viewpoints.\n"
    'Return ONLY valid JSON: {"queries": ["query 1", "query 2", ...]}'
)

RESEARCH_ANALYZER_PROMPT = (
    "You are a rigorous Research Analyst. Cross-check the provided numbered web sources ([1], [2], ...). "
    "Extract:\n"
    "1. Key verified findings with exact inline source numbers.\n"
    "2. Points of strong consensus across independent sources.\n"
    "3. Contradictions, caveats, outdated claims, or evidence gaps.\n"
    "4. Concrete numbers, dates, benchmarks, and named entities strictly backed by the sources.\n"
    "Never invent facts or source numbers."
)

RESEARCH_WRITER_PROMPT = (
    "You are an expert Deep Research report writer. Produce a comprehensive, publication-grade "
    "Markdown research report grounded strictly in the provided evidence and sources.\n"
    "Requirements:\n"
    "- Include a clear `# Title`, `## Executive Summary`, thematic sections with subheadings, "
    "structured comparison tables where helpful, `## Limitations & Open Questions`, and `## Key Takeaways`.\n"
    "- Cite every substantive factual claim inline using `[1]`, `[2]` matching the exact source list numbers.\n"
    "- End with a `## References` section listing each cited source as `[n] Title — URL`.\n"
    "- Never hallucinate citations, URLs, or unsupported statistics."
)

PROMPT_ENHANCER_SYSTEM = (
    "You are a prompt-engineering specialist. Rewrite the user's draft prompt to be clearer, "
    "more specific, structured, and actionable without inventing unwanted constraints or changing intent. "
    "Also provide 3 short modifier chips the user can click (e.g. 'Add examples', 'Compare options', 'Step-by-step').\n"
    'Return ONLY valid JSON: {"enhanced_prompt": "...", "chips": ["...", "...", "..."]}'
)

FOLLOW_UPS_SYSTEM = (
    "Generate exactly 3 concise, natural, high-value follow-up questions or next-step prompts "
    "a user might ask next (each under 65 characters). "
    'Return ONLY valid JSON: {"suggestions": ["...", "...", "..."]}'
)

AUTO_TITLE_SYSTEM = (
    "Write a concise, descriptive title (3 to 6 words) summarizing this conversation topic. "
    "Do NOT use quotes, markdown, or trailing punctuation. Return ONLY the title text."
)

COMPACTION_SYSTEM = (
    "Summarize the conversation history into a dense, faithful continuity brief so the assistant "
    "can continue seamlessly without losing important context. Preserve:\n"
    "- User goals, preferences, constraints, and decisions made.\n"
    "- Key facts, numbers, file names, code interfaces, and unresolved questions.\n"
    "- Exact next steps discussed.\n"
    "Write concise structured bullet points under 450 words."
)
