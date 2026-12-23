export class GraphError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "GraphError";
    this.code = code;
    this.details = details;
  }
}

export function buildGraph(input) {
  void input;
  throw new Error("Not implemented");
}

export function selectSubgraph(graph, targets) {
  void graph;
  void targets;
  throw new Error("Not implemented");
}

export function computeStages(graph) {
  void graph;
  throw new Error("Not implemented");
}

export function criticalPath(graph) {
  void graph;
  throw new Error("Not implemented");
}
