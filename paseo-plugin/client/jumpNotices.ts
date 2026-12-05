import type { ChatNavigationFailure } from "./chatNavigation";

export const JUMPING_NOTICE = "채팅에서 찾는 중…";
export const DEEP_JUMP_NOTICE_DETAIL =
  "오래된 기록을 불러오는 중입니다. 깊은 항목은 수십 초 걸릴 수 있지만 설정한 시간 제한에서 중단됩니다.";

export const JUMP_FAILURE_DEEP_TIME_LIMIT = "깊은 항목 — 시간 제한으로 중단";
export const JUMP_FAILURE_PAGINATION_STALL = "오래된 기록 로딩이 멈춰 도달하지 못했습니다";
export const JUMP_FAILURE_DEEP = "오래된 기록을 불러오는 중 도달하지 못했습니다";
export const JUMP_FAILURE_NOT_IN_HISTORY = "세션 기록에서 해당 항목을 찾지 못했습니다";
export const JUMP_FAILURE_CHAT_UNAVAILABLE = "채팅 화면을 확인할 수 없어 이동하지 못했습니다";
export const JUMP_FAILURE_TIMED_OUT = "시간 안에 채팅에서 찾지 못했습니다";
export const JUMP_FAILURE_LOADED_RANGE = "로드된 채팅 범위에서 찾지 못했습니다";
export const JUMP_FAILURE_GENERIC = "채팅에서 해당 항목을 찾지 못했습니다";

const COLLAPSED_OR_STALLED_DETAIL =
  "이전 기록 불러오기가 멈췄거나, 항목이 접힌 요약 안에 있거나, jump 가능한 식별자가 없을 수 있습니다.";
const COLLAPSED_DETAIL =
  "식별자가 없는 행이나 호스트의 접힌 요약 안에 있는 항목은 jump로 찾을 수 없습니다.";

export type JumpFailureNotice = {
  message: string;
  detail: string | null;
};

export function jumpFailureNotice(failure?: ChatNavigationFailure): JumpFailureNotice {
  if (failure?.cutoff === "deep_jump_time_limit") {
    return {
      message: JUMP_FAILURE_DEEP_TIME_LIMIT,
      detail: "설정의 Deep jump time limit을 늘릴 수 있습니다.",
    };
  }
  if (failure?.cutoff === "pagination_stall") {
    return {
      message: JUMP_FAILURE_PAGINATION_STALL,
      detail: COLLAPSED_OR_STALLED_DETAIL,
    };
  }
  if (failure?.kind === "not_in_history") {
    return { message: JUMP_FAILURE_NOT_IN_HISTORY, detail: null };
  }
  if (failure?.kind === "unavailable") {
    return { message: JUMP_FAILURE_CHAT_UNAVAILABLE, detail: null };
  }
  if (failure?.kind === "timeout" || failure?.cutoff === "deadline") {
    return { message: JUMP_FAILURE_TIMED_OUT, detail: null };
  }
  if (failure?.deepSeek || failure?.paginationObserved) {
    return {
      message: JUMP_FAILURE_DEEP,
      detail: COLLAPSED_OR_STALLED_DETAIL,
    };
  }
  if (failure?.kind === "cutoff") {
    return {
      message: JUMP_FAILURE_LOADED_RANGE,
      detail: COLLAPSED_DETAIL,
    };
  }
  return {
    message: JUMP_FAILURE_GENERIC,
    detail: COLLAPSED_DETAIL,
  };
}

export function isJumpFailureNotice(message: string | null): boolean {
  return message === JUMP_FAILURE_DEEP_TIME_LIMIT ||
    message === JUMP_FAILURE_PAGINATION_STALL ||
    message === JUMP_FAILURE_DEEP ||
    message === JUMP_FAILURE_NOT_IN_HISTORY ||
    message === JUMP_FAILURE_CHAT_UNAVAILABLE ||
    message === JUMP_FAILURE_TIMED_OUT ||
    message === JUMP_FAILURE_LOADED_RANGE ||
    message === JUMP_FAILURE_GENERIC;
}
