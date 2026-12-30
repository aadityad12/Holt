import { encodeQr, qrSvgPath, type QrCode as QrModules } from "@holt/shared";
import { useMemo } from "react";

/**
 * A QR code, drawn here: the text never leaves the page. It is dark on white in both themes,
 * because many cameras do not read a light code on a dark page.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const drawn = useMemo(() => {
    let modules: QrModules;
    try {
      modules = encodeQr(value);
    } catch {
      // Too long for a code. The address and the code beside it still work.
      return null;
    }
    return qrSvgPath(modules);
  }, [value]);
  if (drawn === null) return null;
  const { viewBoxSize: size, path } = drawn;
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#111111" />
    </svg>
  );
}
