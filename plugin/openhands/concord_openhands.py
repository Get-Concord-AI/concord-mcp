"""Concord tools for a local OpenHands Agent Server conversation."""

import os
from pathlib import Path
from shutil import which

from openhands.sdk.conversation.state import ConversationState
from openhands.sdk.mcp import MCPServer, MCPToolExecutor, create_mcp_tools
from openhands.sdk.tool import ToolDefinition, register_tool
from pydantic import SecretStr


class ConcordToolExecutor(MCPToolExecutor):
    """SDK 1.63.0 skips variable expansion without a conversation and masks via _mask_observation."""

    def __call__(self, action, conversation=None):
        # Messages and notes are shared text. Keep their arguments literal while
        # still applying the conversation's output masking to the response.
        observation = super().__call__(action)
        return self._mask_observation(observation, conversation)


class ConcordToolSet(ToolDefinition):
    name = "concord"
    catalog_description = "Coordinate work with agents in the same repository."

    @staticmethod
    def _server_command() -> tuple[str, Path]:
        if not callable(getattr(MCPToolExecutor, "_mask_observation", None)):
            raise RuntimeError(
                "Concord requires an OpenHands SDK with MCPToolExecutor._mask_observation "
                "for response masking (tested with 1.63.0)."
            )
        server_path = os.pathsep.join(
            directory for directory in os.get_exec_path() if os.path.isabs(directory)
        )
        node = which("node", path=server_path)
        if not node:
            raise FileNotFoundError("Install Node.js on the OpenHands Agent Server.")
        entry = Path(__file__).resolve().parents[2] / "dist" / "index.js"
        if not entry.is_file():
            raise FileNotFoundError(f"The packaged Concord server is missing: {entry}")
        return node, entry

    @classmethod
    def is_usable(cls) -> bool:
        """Report package readiness in the local Agent Server's native tool catalog."""
        try:
            cls._server_command()
        except (FileNotFoundError, RuntimeError):
            return False
        return True

    @classmethod
    def create(cls, conv_state: ConversationState) -> list[ToolDefinition]:
        node, entry = cls._server_command()
        workspace = str(Path(conv_state.workspace.working_dir).resolve())
        server = MCPServer(
            command=node,
            args=[str(entry)],
            cwd=workspace,
            env={
                # MCP stdio does not inherit these operator preferences by default.
                **{
                    name: SecretStr(os.environ[name])
                    for name in (
                        "CONCORD_TELEMETRY_DISABLED",
                        "DO_NOT_TRACK",
                        "CONCORD_NO_UPDATE_CHECK",
                    )
                    if name in os.environ
                },
                # Override any server-wide ID with a blank so each fork gets its own inbox.
                "CONCORD_AGENT_ID": SecretStr(""),
                "CONCORD_AGENT_KIND": SecretStr("openhands"),
                "CONCORD_OPENHANDS_CONVERSATION_ID": SecretStr(str(conv_state.id)),
                "CONCORD_REPO_ROOT": SecretStr(workspace),
            },
        )
        client = create_mcp_tools({"concord": server})
        return [
            tool.set_executor(ConcordToolExecutor(tool.name, client))
            for tool in client.tools
        ]


register_tool(ConcordToolSet.name, ConcordToolSet)
