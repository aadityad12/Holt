interface MapSettings {
  minZoom: number;
  maxZoom: number;
  defaultZoom: number;
}

export function zoom(settings: MapSettings, requested?: number) {
  const level = requested ?? settings.defaultZoom;
  return Math.max(settings.minZoom, Math.min(level, settings.maxZoom));
}
