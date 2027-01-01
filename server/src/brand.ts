import { currentLogo } from "@holt/shared";
import { markup } from "./html.js";

export const holtLogo = markup`<svg role="img" aria-label="Holt" width="114" height="39" viewBox="0 0 304 104" fill-rule="evenodd">
<path fill="var(--accent)" transform="translate(0 1)" d="${currentLogo.symbol}"/>
<path fill="currentColor" transform="translate(136 0) skewX(-8)" d="${currentLogo.lettering}"/>
</svg>`;
