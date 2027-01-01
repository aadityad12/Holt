function compareNames(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function buildMetadataIndex(entries) {
  const index = Object.create(null);
  for (const entry of entries) {
    index[entry.name] = {
      size: entry.size,
      contentType: entry.contentType ?? "application/octet-stream",
      updatedAt: entry.updatedAt,
    };
  }
  return index;
}

export function listFiles(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError("entries must be an array");
  }
  const page = Number.isInteger(options.page) && options.page >= 1 ? options.page : 1;
  const pageSize =
    Number.isInteger(options.pageSize) && options.pageSize >= 1
      ? Math.min(options.pageSize, 100)
      : 20;
  const prefix = typeof options.prefix === "string" ? options.prefix : "";

  const filtered = entries
    .filter((entry) => entry.name.startsWith(prefix))
    .slice()
    .sort(compareNames);

  const offset = page * pageSize;
  const items = filtered.slice(offset, offset + pageSize);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));

  return {
    items,
    page,
    pageSize,
    total: filtered.length,
    totalPages,
  };
}
