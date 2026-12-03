export const actionPattern = /^\.asdm\/toolsets\/([\p{L}\p{N}_-]+)\/actions\/[a-zA-Z0-9_-]+\.md$/u;
export const requirementPattern = /^REQ-[\p{L}\p{N}_-]{1,251}$/u;

export function commandEvidence(commandName: string, actionPath: string, assetId: number | undefined, args: string, commandVersion: string) {
  const ids = new Set(args.split(/[\s"'=,;]+/).filter(value => requirementPattern.test(value)));
  return {
    version: 1, commandName, actionPath, commandVersion,
    asdmAssetId: typeof assetId === "number" && Number.isSafeInteger(assetId) && assetId > 0 ? assetId : null,
    reqId: ids.size === 1 ? [...ids][0] : null,
  };
}
