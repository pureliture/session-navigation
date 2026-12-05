import { expect, test } from "bun:test";
import {
  DEEP_JUMP_NOTICE_DETAIL,
  JUMPING_NOTICE,
  JUMP_FAILURE_CHAT_UNAVAILABLE,
  JUMP_FAILURE_DEEP_TIME_LIMIT,
  JUMP_FAILURE_LOADED_RANGE,
  JUMP_FAILURE_PAGINATION_STALL,
  JUMP_FAILURE_TIMED_OUT,
  jumpFailureNotice,
} from "./jumpNotices";

test("jump progress and failure copy distinguishes the deep-jump cap, pagination stall, and loaded-range miss", () => {
  expect(JUMPING_NOTICE).toBe("채팅에서 찾는 중…");
  expect(DEEP_JUMP_NOTICE_DETAIL).toContain("수십 초");

  expect(jumpFailureNotice({
    kind: "cutoff",
    cutoff: "deep_jump_time_limit",
    deepSeek: true,
    paginationObserved: true,
  })).toEqual({
    message: JUMP_FAILURE_DEEP_TIME_LIMIT,
    detail: "설정의 Deep jump time limit을 늘릴 수 있습니다.",
  });

  expect(jumpFailureNotice({
    kind: "cutoff",
    cutoff: "pagination_stall",
    deepSeek: true,
    paginationObserved: true,
  })).toEqual({
    message: JUMP_FAILURE_PAGINATION_STALL,
    detail: "이전 기록 불러오기가 멈췄거나, 항목이 접힌 요약 안에 있거나, jump 가능한 식별자가 없을 수 있습니다.",
  });

  expect(jumpFailureNotice({
    kind: "cutoff",
    cutoff: "no_progress",
    deepSeek: false,
    paginationObserved: false,
  })).toEqual({
    message: JUMP_FAILURE_LOADED_RANGE,
    detail: "식별자가 없는 행이나 호스트의 접힌 요약 안에 있는 항목은 jump로 찾을 수 없습니다.",
  });

  expect(jumpFailureNotice({
    kind: "unavailable",
    deepSeek: false,
    paginationObserved: false,
  })).toEqual({
    message: JUMP_FAILURE_CHAT_UNAVAILABLE,
    detail: null,
  });

  expect(jumpFailureNotice({
    kind: "cutoff",
    cutoff: "deadline",
    deepSeek: true,
    paginationObserved: true,
  })).toEqual({
    message: JUMP_FAILURE_TIMED_OUT,
    detail: null,
  });
});
