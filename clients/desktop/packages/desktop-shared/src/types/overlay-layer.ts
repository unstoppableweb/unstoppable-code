export type OverlayLayerSlot = 'notifications' | 'above-browser';

export interface OverlayLayerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OverlayLayerEdgeAnchor = 'start' | 'end';

export interface OverlayLayerFollow {
  viewport: { width: number; height: number };
  edges: {
    left: OverlayLayerEdgeAnchor;
    right: OverlayLayerEdgeAnchor;
    top: OverlayLayerEdgeAnchor;
    bottom: OverlayLayerEdgeAnchor;
  };
}

export interface OverlayLayerSetBoundsRequest {
  slot: OverlayLayerSlot;
  bounds: OverlayLayerRect | null;
  follow?: OverlayLayerFollow;
}

export interface OverlayLayerFocusRequest {
  slot: OverlayLayerSlot;
  target: 'layer' | 'main';
}

export interface OverlayLayerApi {
  setBounds(request: OverlayLayerSetBoundsRequest): Promise<void>;
  focus(request: OverlayLayerFocusRequest): Promise<void>;
}
