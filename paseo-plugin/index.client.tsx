import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { WorkflowBuilderPanel } from "./client/builder";
import {
  WorkflowCanvasPanel,
  WorkflowCanvasScreen,
  workflowPanelParamsSchema,
} from "./client/canvas";
import { WorkflowFilePanel } from "./client/file-panel";

function WorkflowSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="GitBranch"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addWorkspacePanel({
      id: "workflow-canvas",
      title: "Workflow Canvas",
      icon: "GitBranch",
      locations: ["workspace", "explorer"],
      params: workflowPanelParamsSchema,
      Component: WorkflowCanvasPanel,
    }),
    client.addWorkspacePanel({
      id: "workflow-builder",
      title: "Workflow Builder",
      icon: "SlidersHorizontal",
      locations: ["workspace", "explorer"],
      params: workflowPanelParamsSchema,
      Component: WorkflowBuilderPanel,
    }),
    client.addFilePanel({
      id: "workflow-file",
      title: "Workflow",
      icon: "GitBranch",
      files: { extensions: ["yaml", "yml"] },
      Component: WorkflowFilePanel,
    }),
    client.addScreen({
      id: "main",
      title: "AgenticWorkflow",
      Component: WorkflowCanvasScreen,
    }),
    client.addSidebarHeaderItem({
      id: "agenticworkflow",
      title: "AgenticWorkflow",
      Component: WorkflowSidebarItem,
    }),
    client.addCommandCenterItem({
      id: "open-workflow-canvas",
      title: "Open Workflow Canvas",
      icon: "GitBranch",
      keywords: ["workflow", "dag", "canvas", "agenticworkflow"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "workflow-canvas" });
      },
    }),
    client.addCommandCenterItem({
      id: "split-workflow-builder",
      title: "Split Workflow Builder",
      icon: "SlidersHorizontal",
      keywords: ["workflow", "builder", "yaml", "agenticworkflow"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        try {
          workspaceLayout.open(
            { panelId: "workflow-builder" },
            { placement: { type: "beside" } },
          );
        } catch {
          workspaceLayout.open({ panelId: "workflow-builder" });
        }
      },
    }),
    client.addSlashCommand({
      name: "workflow",
      description: "Open the AgenticWorkflow Canvas panel in this workspace",
      argumentHint: "[builder | filePath]",
      context: "workspace",
      onSubmit({ workspaceLayout, args }) {
        const trimmed = args.trim();
        if (trimmed === "builder") {
          try {
            workspaceLayout.open(
              { panelId: "workflow-builder" },
              { placement: { type: "beside" } },
            );
          } catch {
            workspaceLayout.open({ panelId: "workflow-builder" });
          }
          return;
        }
        workspaceLayout.open({
          panelId: "workflow-canvas",
          params: trimmed ? { filePath: trimmed } : undefined,
        });
      },
    }),
  ];

  return () => {
    for (const stop of cleanups) {
      stop();
    }
  };
}
