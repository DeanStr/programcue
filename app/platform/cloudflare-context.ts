import { createContext, type RouterContextProvider } from "react-router";

export type CloudflareRequestContext = {
  env: CloudflareEnvironment;
  ctx: ExecutionContext;
};

export const cloudflareContext = createContext<CloudflareRequestContext>();
export const requestCorrelationContext = createContext<string>();
export type CspNonces = { script: string; style: string };
export const cspNonceContext = createContext<CspNonces>();

export function getCloudflareContext(context: Readonly<RouterContextProvider>) {
  return context.get(cloudflareContext);
}
