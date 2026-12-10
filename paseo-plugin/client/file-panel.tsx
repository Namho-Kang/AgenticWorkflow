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
import { Pressable, Text, View } from "react-native";
import { type WorkflowDoc, workflowParseRpc } from "../shared/contracts";
import { WorkflowBuilderCore } from "./builder";
import { WorkflowCanvasCore } from "./canvas";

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
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          gap: 8,
        }}
      >
        <Icon name="AlertTriangle" size={24} color={theme.colors.statusDanger} />
        <Text style={{ fontSize: 14, fontWeight: "700", color: theme.colors.foreground }}>
          Unable to read file
        </Text>
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, textAlign: "center" }}>
          {fileText.error.message}
        </Text>
      </View>
    );
  }

  if (!isWorkflowFile) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          gap: 10,
        }}
      >
        <Icon name="FileCode" size={28} color={theme.colors.foregroundMuted} />
        <Text style={{ fontSize: 15, fontWeight: "700", color: theme.colors.foreground }}>
          Not an AgenticWorkflow file
        </Text>
        <Text
          style={{
            fontSize: 12,
            color: theme.colors.foregroundMuted,
            textAlign: "center",
            maxWidth: 360,
          }}
        >
          {`${file.name} does not declare "kind: AgenticWorkflow". Open it with the default file editor, or open Workflow Canvas to view workspace workflows.`}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            try {
              workspaceLayout.open({ panelId: "workflow-canvas" });
            } catch {
              // ignore if workspace unavailable
            }
          }}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 7,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text
            style={{
              fontSize: 12,
              fontWeight: "700",
              color: theme.colors.accentForeground,
            }}
          >
            Open Workflow Canvas
          </Text>
        </Pressable>
      </View>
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

        <View
          style={{
            flexDirection: "row",
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            overflow: "hidden",
          }}
        >
          {(["canvas", "builder"] as const).map((t) => {
            const active = activeTab === t;
            return (
              <Pressable
                key={t}
                accessibilityRole="button"
                onPress={() => setActiveTab(t)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "700",
                    color: active ? theme.colors.accentForeground : theme.colors.foreground,
                  }}
                >
                  {t === "canvas" ? "Canvas" : "Builder"}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {activeTab === "canvas" ? (
        parseQuery.isLoading ? (
          <Loading />
        ) : parseQuery.data?.error || !parseQuery.data?.doc ? (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              gap: 8,
            }}
          >
            <Icon name="AlertTriangle" size={24} color={theme.colors.statusDanger} />
            <Text style={{ fontSize: 14, fontWeight: "700", color: theme.colors.statusDanger }}>
              Invalid AgenticWorkflow YAML
            </Text>
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, textAlign: "center" }}>
              {parseQuery.data?.error || "Switch to Builder > YAML to fix syntax errors."}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setActiveTab("builder")}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "700",
                  color: theme.colors.accentForeground,
                }}
              >
                Open in Builder
              </Text>
            </Pressable>
          </View>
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
