from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any


@dataclass
class AdapterResult:
    ok: bool
    output: str
    mode: str  # "peer_direct" | "a2a_http" | "simulator"
    conversation_id: str = ""
    peer_id: str = ""
    error: str = ""


class AgentAdapter(ABC):
    """Common interface for executing tasks against internal Direct Peers, external A2A/MCP endpoints, or simulator."""

    @abstractmethod
    async def execute(
        self,
        agent: dict[str, Any],
        prompt: str,
        *,
        conversation_id: str = "",
        revision_comment: str = "",
    ) -> AdapterResult:
        raise NotImplementedError
