export function awsMcpRegion(url: string) {
  return /^https:\/\/aws-mcp\.([a-z]{2}(?:-[a-z]+)+-[1-9]\d*)\.api\.aws\/mcp$/.exec(url)?.[1];
}
