import { connect } from "@vercel/connect/eve";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { LINEAR_CONNECTOR } from "../lib/config";

// A deployment without a Linear connector has no Linear tools. The API key can
// write. Reviews only read, so the model sees read tools only.
export default defineDynamic(() =>
  LINEAR_CONNECTOR
    ? defineMcpClientConnection({
        url: "https://mcp.linear.app/mcp",
        description:
          "The team's Linear workspace. Read the PR's issue, its parent and sub-issues, comments, and linked plan documents.",
        instanceKey: LINEAR_CONNECTOR,
        auth: connect({
          connector: LINEAR_CONNECTOR,
          principalType: "app",
        }),
        tools: {
          allow: [
            "get_issue",
            "list_issues",
            "list_comments",
            "get_document",
            "list_documents",
            "get_project",
            "list_projects",
            "get_team",
            "list_teams",
            "get_user",
          ],
        },
      })
    : null,
);
