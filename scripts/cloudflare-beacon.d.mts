import type { HtmlTagDescriptor, Plugin } from 'vite';

export const BEACON_SRC: string;
export function readBeaconToken(raw: string | undefined): string | undefined;
export function beaconTag(token: string): HtmlTagDescriptor;
export function cloudflareBeaconPlugin(options?: { token?: string }): Plugin;
