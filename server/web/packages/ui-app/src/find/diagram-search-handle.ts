export interface DiagramSearchHandle {
  search: (query: string) => string[];
  reveal: (nodeId: string) => void;
  clear: () => void;
}
