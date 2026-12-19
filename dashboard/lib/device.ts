"use client";
// Which device the pages show (Mac, iPhone or both), shared by every page and kept in localStorage.
import { useSyncExternalStore } from "react";
import { DEVICES, type Device } from "./queries";

const KEY = "stt-dev"; // default: Mac + iPhone together
const listeners = new Set<() => void>();
const read = (): Device => {
  const v = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
  return (DEVICES as readonly string[]).includes(v ?? "") ? (v as Device) : "all";
};

export function useDevice(): [Device, (d: Device) => void] {
  const dev = useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    read,
    () => "all" as Device,
  );
  return [dev, (d) => { localStorage.setItem(KEY, d); listeners.forEach((l) => l()); }];
}

export const DEVICE_LABEL: Record<Device, string> = { all: "Mac + iPhone", mac: "Mac", iphone: "iPhone" };
export const DEVICE_COLOR = { mac: "#4c90f0", iphone: "#bd6bd9" } as const;
