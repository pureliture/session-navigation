import {
  Icon as UiIcon,
  ScrollView as UiScrollView,
  TextInput as UiTextInput,
} from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import {
  Pressable,
  ScrollView as RnScrollView,
  Text,
  TextInput as RnTextInput,
  View,
} from "react-native";
import type { Row } from "../shared/sessionNav";
import type { Capabilities } from "./capabilities";
import { SessionNavEmptyRowsText } from "./fallbackEmptyState";
import type { OutlineRow } from "./outlineGrouping";
import { MemoOutlineRowItem } from "./outlineRows";
import type { OutlineScrollDriver } from "./outlineScroll";
import { openSessionNavSettings } from "./registration";

const ScrollView = UiScrollView ?? RnScrollView;
const TextInput = UiTextInput ?? RnTextInput;

export function SessionNavSettingsButton({
  styles,
  iconColor,
  onOpenSettings,
}: {
  styles: any;
  iconColor: string;
  onOpenSettings?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open session navigation settings"
      style={styles.iconBtn}
      onPress={() => {
        if (onOpenSettings) onOpenSettings();
        else openSessionNavSettings();
      }}
    >
      {typeof UiIcon === "function" ? (
        <UiIcon name="Settings" size={13} color={iconColor} />
      ) : (
        <Text style={styles.iconBtnText}>⚙</Text>
      )}
    </Pressable>
  );
}

export type OutlineToolbarActionsProps = {
  styles: any;
  searchOpen: boolean;
  hasQuery: boolean;
  isRefreshing: boolean;
  settingsButton: ReactNode;
  onToggleSearch: () => void;
  onJumpToLatest: () => void;
  onRefresh: () => void;
};

export function OutlineToolbarActions({
  styles,
  searchOpen,
  hasQuery,
  isRefreshing,
  settingsButton,
  onToggleSearch,
  onJumpToLatest,
  onRefresh,
}: OutlineToolbarActionsProps) {
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Toggle filter search"
        style={[styles.iconBtn, searchOpen || hasQuery ? styles.iconBtnActive : null]}
        onPress={onToggleSearch}
      >
        <Text style={[styles.iconBtnText, searchOpen || hasQuery ? styles.iconBtnTextActive : null]}>
          {searchOpen ? "✕" : "🔍"}
        </Text>
      </Pressable>
      {settingsButton}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Jump to latest row"
        accessibilityHint="Moves to the newest row and resumes automatic following"
        style={styles.iconBtn}
        onPress={onJumpToLatest}
      >
        <Text style={styles.iconBtnText}>↓</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Refresh outline"
        accessibilityState={{ disabled: isRefreshing }}
        style={[styles.iconBtn, isRefreshing ? styles.iconBtnActive : null]}
        disabled={isRefreshing}
        onPress={onRefresh}
      >
        <Text style={[styles.iconBtnText, isRefreshing ? styles.iconBtnTextActive : null]}>
          {isRefreshing ? "…" : "↻"}
        </Text>
      </Pressable>
    </>
  );
}

export type OutlineSearchBarProps = {
  styles: any;
  placeholderTextColor: string;
  value: string;
  onChangeText: (text: string) => void;
};

export function OutlineSearchBar({
  styles,
  placeholderTextColor,
  value,
  onChangeText,
}: OutlineSearchBarProps) {
  return (
    <View style={styles.searchBar}>
      <TextInput
        style={styles.searchInput}
        placeholder="Filter outline items…"
        placeholderTextColor={placeholderTextColor}
        value={value}
        onChangeText={onChangeText}
        clearButtonMode="while-editing"
      />
    </View>
  );
}

export type OutlineTimelineListProps = {
  styles: any;
  theme: any;
  compact: boolean;
  hasDocument: boolean;
  sessionViewKey: string;
  resolvedScopeKey: string | null;
  agentId: string;
  query: string;
  fallbackNeeded: boolean;
  listQueryState: { isPending: boolean; fetchStatus: string };
  fallbackQueryState: { isPending: boolean; fetchStatus: string };
  fallbackOlderStatus: any;
  groupedRows: readonly OutlineRow[];
  selectedGroupId: string | null;
  activeRowKey: string | null;
  expandedGroups: Readonly<Record<string, boolean>>;
  pendingGroupId: string | null;
  capabilities: Capabilities | undefined;
  lastActionByItem: Readonly<Record<string, "hide" | "summarize">>;
  listRef: { current: any };
  scrollDriverRef: { current: OutlineScrollDriver | null };
  scrollState: any;
  handleOutlineScroll: (ev: any) => void;
  onPressRow: (row: Row) => void;
  onToggleGroup: (groupId: string, currentlyExpanded: boolean) => void;
  onHideRow: (row: Row, mode: "hide" | "summarize") => void;
  onUnhideRow: (row: Row) => void;
  onGroupBatch: (group: OutlineRow & { type: "group" }, action: "hide" | "summarize" | "unhide") => void;
};

export function OutlineTimelineList({
  styles,
  theme,
  compact,
  hasDocument,
  sessionViewKey,
  resolvedScopeKey,
  agentId,
  query,
  fallbackNeeded,
  listQueryState,
  fallbackQueryState,
  fallbackOlderStatus,
  groupedRows,
  selectedGroupId,
  activeRowKey,
  expandedGroups,
  pendingGroupId,
  capabilities,
  lastActionByItem,
  listRef,
  scrollDriverRef,
  scrollState,
  handleOutlineScroll,
  onPressRow,
  onToggleGroup,
  onHideRow,
  onUnhideRow,
  onGroupBatch,
}: OutlineTimelineListProps) {
  if (groupedRows.length === 0) {
    return (
      <View style={[styles.list, styles.emptyContainer]}>
        <SessionNavEmptyRowsText
          resolvedScopeKey={resolvedScopeKey}
          fallbackNeeded={fallbackNeeded}
          agentId={agentId}
          listQuery={listQueryState}
          fallbackQuery={fallbackQueryState}
          hasQuery={Boolean(query)}
          olderStatus={fallbackOlderStatus}
          style={styles.emptyText}
        />
      </View>
    );
  }

  return (
    <View
      style={styles.list}
      {...({
        onWheel: (ev: any) => scrollDriverRef.current?.handleWheel(ev),
      } as Record<string, unknown>)}
    >
      <ScrollView
        ref={listRef}
        key={sessionViewKey || "outline-list"}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        nestedScrollEnabled={true}
        scrollEventThrottle={16}
        onScrollBeginDrag={() => scrollDriverRef.current?.handleDragStart()}
        onScroll={handleOutlineScroll}
        onScrollEndDrag={handleOutlineScroll}
        onMomentumScrollEnd={handleOutlineScroll}
        onLayout={(ev: any) =>
          scrollDriverRef.current?.handleLayout(listRef.current, ev, scrollState)
        }
        onContentSizeChange={(_w: number, h: number) =>
          scrollDriverRef.current?.handleContentSizeChange(listRef.current, h, scrollState)
        }
      >
        {groupedRows.map((item) => {
          if (item.type === "group") {
            return (
              <MemoOutlineRowItem
                key={item.key}
                item={item}
                isSelected={selectedGroupId === item.groupId}
                isExpanded={!!expandedGroups[item.groupId]}
                isPending={pendingGroupId === item.groupId}
                resolvedScopeKey={resolvedScopeKey}
                capabilities={capabilities}
                lastActionMode={undefined}
                compact={compact}
                hasDocument={hasDocument}
                theme={theme}
                styles={styles}
                onPressRow={onPressRow}
                onToggleGroup={onToggleGroup}
                onHideRow={onHideRow}
                onUnhideRow={onUnhideRow}
                onGroupBatch={onGroupBatch}
              />
            );
          }
          const rowKey = item.key;
          return (
            <MemoOutlineRowItem
              key={item.key}
              item={item}
              isSelected={activeRowKey === rowKey}
              isExpanded={false}
              isPending={false}
              resolvedScopeKey={resolvedScopeKey}
              capabilities={capabilities}
              lastActionMode={lastActionByItem[rowKey]}
              compact={compact}
              hasDocument={hasDocument}
              theme={theme}
              styles={styles}
              onPressRow={onPressRow}
              onToggleGroup={onToggleGroup}
              onHideRow={onHideRow}
              onUnhideRow={onUnhideRow}
              onGroupBatch={onGroupBatch}
            />
          );
        })}
      </ScrollView>
    </View>
  );
}
