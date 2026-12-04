"use client";
import { useEffect } from "react";
import { markAttemptsDone } from "../attempt";

/** Remembers in this browser that the sign-in finished, so reopening the link says so. */
export function MarkConnectDone() {
  useEffect(() => markAttemptsDone(), []);
  return null;
}
