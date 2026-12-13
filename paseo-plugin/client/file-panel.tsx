import {
  type PluginFilePanelProps,
  useFileText,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { type WorkflowDoc, workflowParseRpc } from "../shared/contracts";
import { WorkflowBuilderCore } from "./builder";
import { WorkflowCanvasCore } from "./canvas";
import { CenteredStateCard, SegmentedControl } from "./shared-ui";

const AGENTIC_WORKFLOW_KIND_RE = /^\s*kind:\s*['"]?AgenticWorkflow['"]?\s*(?:#.*)?$/m;

export function WorkflowFilePanel({
  theme,
  layout,
  host,
  workspaceId,
  file,
  tab,
  navigation,
}: PluginFilePanelProps) {
  const fileText = useFileText(file);
  const parseYaml = useRpc(workflowParseRpc);
  const queryClient = useQueryClient();
  const cwd = useWorkspace(workspaceId, (w) => w.directory) ?? undefined;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { setTitle, setModified } = tab;

  const [activeTab, setActiveTab] = useState<"canvas" | "builder">("canvas");

  const text = fileText.status === "ready" ? fileText.text : null;
  const isWorkflowFile = text !== null && AGENTIC_WORKFLOW_KIND_RE.test(text);

  const parseQuery = useQuery({
    queryKey: ["agenticworkflow", "fileParse", file.path, text ?? ""],
    queryFn: () => parseYaml({ yaml: text! }),
    enabled: isWorkflowFile && text !== null,
  });

  useEffect(() => {
    if (isWorkflowFile && parseQuery.data?.doc?.metadata?.name) {
      setTitle(parseQuery.data.doc.metadata.name);
    } else {
      setTitle(null);
    }
  }, [isWorkflowFile, parseQuery.data?.doc?.metadata?.name, setTitle]);

  const handleSaveFile = useCallback(
    async (yaml: string, _doc: WorkflowDoc) => {
      await file.writeText(yaml);
      void queryClient.invalidateQueries({ queryKey: ["agenticworkflow"] });
    },
    [file, queryClient],
  );

  if (fileText.status === "loading") {
    return <Loading />;
  }

  if (fileText.status === "error") {
    return (
      <CenteredStateCard
        theme={theme}
        icon="AlertTriangle"
        title="Unable to read file"
        message={fileText.error.message}
        danger
        compact={layout.compact}
      />
    );
  }

  if (!isWorkflowFile) {
    return (
      <CenteredStateCard
        theme={theme}
        icon="FileCode"
        title="Not an AgenticWorkflow file"
        message={`${file.name} does not declare "kind: AgenticWorkflow". Open it with the default file editor, or open Workflow Canvas to view workspace workflows.`}
        actionLabel="Open Workflow Canvas"
        onAction={() => {
          try {
            workspaceLayout.open({ panelId: "workflow-canvas" });
          } catch {
            // ignore if workspace unavailable
          }
        }}
        compact={layout.compact}
      />
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Top File Panel Switcher Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: layout.compact ? 10 : 14,
          paddingVertical: 7,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
          <Icon name="GitBranch" size={14} color={theme.colors.accent} />
          <Text
            numberOfLines={1}
            style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}
          >
            {file.name}
          </Text>
        </View>

        <SegmentedControl
          theme={theme}
          options={[
            { value: "canvas", label: "Canvas" },
            { value: "builder", label: "Builder" },
          ]}
          value={activeTab}
          onChange={setActiveTab}
        />
      </View>

      {activeTab === "canvas" ? (
        parseQuery.isLoading ? (
          <Loading />
        ) : parseQuery.data?.error || !parseQuery.data?.doc ? (
          <CenteredStateCard
            theme={theme}
            icon="AlertTriangle"
            title="Invalid AgenticWorkflow YAML"
            message={parseQuery.data?.error || "Switch to Builder > YAML to fix syntax errors."}
            actionLabel="Open in Builder"
            onAction={() => setActiveTab("builder")}
            danger
            compact={layout.compact}
          />
        ) : (
          <WorkflowCanvasCore
            theme={theme}
            layout={layout}
            hostId={host.id}
            workspaceId={workspaceId}
            cwd={cwd}
            fixedDoc={parseQuery.data.doc}
            fixedFilePath={file.path}
            navigation={navigation}
            hideWorkflowPicker
            onOpenBuilder={() => setActiveTab("builder")}
          />
        )
      ) : (
        <WorkflowBuilderCore
          theme={theme}
          layout={layout}
          workspaceId={workspaceId}
          cwd={cwd}
          fixedFilePath={file.path}
          externalYaml={text ?? ""}
          onExternalSave={handleSaveFile}
          onDirtyChange={setModified}
          hideWorkflowPicker
          onOpenCanvas={() => setActiveTab("canvas")}
        />
      )}
    </View>
  );
}
