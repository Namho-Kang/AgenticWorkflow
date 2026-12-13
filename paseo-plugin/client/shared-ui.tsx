import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { ProviderSummary, WorkflowSummary } from "../shared/contracts";

type IconName = string;

export function SegmentedControl<T extends string>({
  theme,
  options,
  value,
  onChange,
}: {
  theme: PluginTheme;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        overflow: "hidden",
      }}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            accessibilityRole="button"
            onPress={() => onChange(opt.value)}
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
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function CenteredStateCard({
  theme,
  icon,
  title,
  message,
  actionLabel,
  onAction,
  danger = false,
  compact = false,
}: {
  theme: PluginTheme;
  icon: IconName;
  title: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  danger?: boolean;
  compact?: boolean;
}) {
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        padding: compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
        gap: 9,
      }}
    >
      <Icon
        name={icon}
        size={26}
        color={danger ? theme.colors.statusDanger : theme.colors.foregroundMuted}
      />
      <Text
        style={{
          fontSize: 14,
          fontWeight: "700",
          color: danger ? theme.colors.statusDanger : theme.colors.foreground,
          textAlign: "center",
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
          maxWidth: 360,
        }}
      >
        {message}
      </Text>
      {actionLabel && onAction ? (
        <Pressable
          accessibilityRole="button"
          onPress={onAction}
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
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function WorkflowPickerModal({
  theme,
  title,
  open,
  onOpenChange,
  files,
  folder,
  selectedFilePath,
  onSelect,
  showTriggerMeta = true,
}: {
  theme: PluginTheme;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  files: WorkflowSummary[];
  folder?: string;
  selectedFilePath?: string | null;
  onSelect: (wf: WorkflowSummary) => void;
  showTriggerMeta?: boolean;
}) {
  return (
    <Modal title={title} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 8 }}>
          {files.length === 0 ? (
            <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
              {`No workflow YAML files found in ${folder || ".agenticWorkflows/"}.`}
            </Text>
          ) : (
            files.map((wf) => {
              const isSelected = wf.filePath === selectedFilePath;
              return (
                <Pressable
                  key={wf.filePath}
                  accessibilityRole="button"
                  onPress={() => {
                    onSelect(wf);
                    onOpenChange(false);
                  }}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1,
                    gap: showTriggerMeta ? 3 : 2,
                  }}
                >
                  {showTriggerMeta ? (
                    <>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: "700",
                            color: theme.colors.foreground,
                          }}
                        >
                          {wf.name}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: "600",
                            color: isSelected ? theme.colors.accent : theme.colors.foregroundMuted,
                          }}
                        >
                          {`${wf.stepCount} steps · ${wf.triggerType}`}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                      >
                        {wf.fileName}
                      </Text>
                    </>
                  ) : (
                    <>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: "700",
                          color: theme.colors.foreground,
                        }}
                      >
                        {wf.name}
                      </Text>
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {`${wf.fileName} · ${wf.stepCount} steps`}
                      </Text>
                    </>
                  )}
                </Pressable>
              );
            })
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function ProviderPickerModal({
  theme,
  title,
  open,
  onOpenChange,
  providers,
  selectedProvider,
  onSelect,
  showDefaultModel = true,
}: {
  theme: PluginTheme;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: ProviderSummary[];
  selectedProvider?: string | null;
  onSelect: (provider: ProviderSummary) => void;
  showDefaultModel?: boolean;
}) {
  return (
    <Modal title={title} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 8 }}>
          {providers.length === 0 ? (
            <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
              No Paseo providers detected on this host.
            </Text>
          ) : (
            providers.map((p) => {
              const isSelected = p.id === selectedProvider;
              return (
                <Pressable
                  key={p.id}
                  accessibilityRole="button"
                  onPress={() => {
                    onSelect(p);
                    onOpenChange(false);
                  }}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1,
                    gap: showDefaultModel ? 3 : 2,
                  }}
                >
                  {showDefaultModel ? (
                    <>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: "700",
                            color: theme.colors.foreground,
                          }}
                        >
                          {p.name}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: "600",
                            color: p.available
                              ? theme.colors.statusSuccess
                              : theme.colors.foregroundMuted,
                          }}
                        >
                          {p.available ? "Available" : "Unavailable"}
                        </Text>
                      </View>
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {p.defaultModel
                          ? `Default: ${p.defaultModel} · ${p.models.length} models`
                          : `${p.models.length} models`}
                      </Text>
                    </>
                  ) : (
                    <>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: "700",
                          color: theme.colors.foreground,
                        }}
                      >
                        {p.name}
                      </Text>
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {`${p.models.length} models · ${p.available ? "Available" : "Unavailable"}`}
                      </Text>
                    </>
                  )}
                </Pressable>
              );
            })
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
