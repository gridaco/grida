"use client";

import { useContext } from "react";
import { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";
import { ToolReport } from "@/lib/agent-chat/tool-report";
import {
  BrowserOpen,
  handleBrowserLinkClick,
} from "@/lib/desktop/browser-open-context";
import { ToolCardContent } from "./tool-card";
import { ToolFileDiff } from "./tool-diff";

function Source({ title, url }: { title?: string; url: string }) {
  const open = useContext(BrowserOpen);
  const host = new URL(url).hostname;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={url}
      onClick={(event) => handleBrowserLinkClick(event, open)}
      className="block min-w-0 truncate underline-offset-2 hover:text-foreground hover:underline"
    >
      {title && title !== host && (
        <span className="mr-1.5 text-foreground">{title}</span>
      )}
      {title ? host : url}
    </a>
  );
}

function Body({ report }: { report: ToolReport }) {
  switch (report.kind) {
    case "web":
      return (
        <>
          {report.query && (
            <div className="text-foreground">{report.query}</div>
          )}
          {report.url && <Source url={report.url} />}
          {report.hits?.map((hit) => (
            <Source key={hit.url} {...hit} />
          ))}
        </>
      );
    case "command":
      return (
        <ToolCardContent
          entry={{
            type: "dynamic-tool",
            toolName: chat_vocabulary.TOOL_NAMES.exec_command,
            toolCallId: "command",
            input: { command: report.command },
            ...(report.output !== undefined || report.exitCode !== undefined
              ? {
                  state: "output-available",
                  output: { output: report.output, exit_code: report.exitCode },
                }
              : { state: "input-available" }),
          }}
        />
      );
    case "edit":
      return report.files.map((file, index) => (
        <div key={index} className="min-w-0 space-y-1">
          <div className="truncate font-mono" title={file.path}>
            {file.path}
          </div>
          <ToolFileDiff
            path={file.path}
            oldContent={file.before}
            newContent={file.after}
          />
        </div>
      ));
    case "file":
      return (
        <>
          {report.query && <div>{report.query}</div>}
          {report.path && <div className="font-mono">{report.path}</div>}
        </>
      );
    case "mcp":
      return (
        <>
          <div className="font-mono">
            {[report.server, report.name].filter(Boolean).join(" · ")}
          </div>
          {report.progress && <div>{report.progress}</div>}
        </>
      );
    case "other":
    case "skill":
      return <div className="font-mono">{report.name}</div>;
    case "review":
      return (
        <>
          <div>
            {[report.status, report.risk && report.risk + " risk"]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {report.reason && <div>{report.reason}</div>}
        </>
      );
    case "agents":
      return (
        report.count && (
          <div>
            {report.count} {report.count === 1 ? "agent" : "agents"}
          </div>
        )
      );
    case "tools":
      return report.query && <div>{report.query}</div>;
    case "wait":
      return (
        report.durationMs !== undefined && (
          <div>{report.durationMs / 1000} s</div>
        )
      );
  }
}

/** Render only the bounded report. A tool name cannot opt into a native action. */
export function ToolReportContent({ report }: { report: ToolReport }) {
  if (!ToolReport.valid(report)) return null;
  return (
    <div className="min-w-0 space-y-1 text-[11px] wrap-anywhere text-muted-foreground">
      <Body report={report} />
      {report.truncated && <div>Showing part of the result</div>}
    </div>
  );
}
