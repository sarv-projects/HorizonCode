/**
 * skills-from-mcp.ts — skills-from-MCP read half (ruling **1289**).
 *
 * Discovery + preview only: find `skill://` resources on an MCP server, read
 * them, and bind a preview to a content digest + crystallize posture.
 * Nothing here writes — crystallizing stays the host command
 * (`saveVerifiedSkill`, human/host command ONLY) and remains refused under
 * EffectHost-on until a home/workspace OwnerLog route exists (ruling 1185).
 */

import { sha256Hex } from "../../contracts";
import { effectHostKernelMode } from "../effect-kernel-mutation-route";
import type { McpResourceContent, McpResourceInfo } from "./client";

/** Reads one resource's text by URI (injected so previews stay hermetic). */
export type McpSkillContentReader = (uri: string) => Promise<McpResourceContent>;

export interface McpSkillPreview {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** sha256 hex of the exact text read — the digest a crystallize would bind. */
  digestSha256: string;
  /** UTF-8 byte length of the text read. */
  bytes: number;
  /** Whether/how the skill could be crystallized from here (never writes). */
  crystallize: string;
}

/** Skill resources are `skill://` URIs (HorizonCode convention), scheme-insensitive. */
export function isMcpSkillResource(resource: McpResourceInfo): boolean {
  return /^skill:\/\//i.test(resource.uri.trim());
}

/** Filter a `resources/list` claim set down to skill resources, order kept. */
export function identifyMcpSkillResources(resources: readonly McpResourceInfo[]): McpResourceInfo[] {
  return resources.filter(isMcpSkillResource);
}

/**
 * Read + preview one skill resource. `env` decides the crystallize posture
 * text only — the preview itself never writes and never mints a grant.
 */
export async function previewMcpSkillResource(
  claim: McpResourceInfo,
  read: McpSkillContentReader,
  env: Record<string, string | undefined> = process.env,
): Promise<McpSkillPreview> {
  if (!isMcpSkillResource(claim)) {
    throw new Error(`HZ_PRECONDITION_FAILED: MCP resource URI must use skill:// scheme (got ${JSON.stringify(claim.uri)})`);
  }
  const content = await read(claim.uri);
  if (typeof content?.text !== "string") {
    throw new Error(`HZ_PRECONDITION_FAILED: MCP skill resource ${claim.uri} returned no text content`);
  }
  const mode = effectHostKernelMode(env);
  return {
    uri: claim.uri,
    name: claim.name,
    description: claim.description,
    mimeType: content.mimeType ?? claim.mimeType,
    digestSha256: sha256Hex(content.text),
    bytes: new TextEncoder().encode(content.text).length,
    crystallize:
      mode !== "off"
        ? "ambient saveVerifiedSkill refused under EffectHost; use saveVerifiedSkillViaKernel (kernel OwnerLog route, ruling 1294)"
        : "available via saveVerifiedSkill (host command only; preview writes nothing)",
  };
}
