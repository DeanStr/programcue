import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StyleNonce } from "./scoped-style";

export function renderWithStyleNonce(element: ReactNode) {
  return renderToStaticMarkup(
    <StyleNonce value="test-style-nonce-1234567890">{element}</StyleNonce>,
  );
}
