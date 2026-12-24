declare module "*/public/desktop/lan.js" {
  export function turnLease(ice?: RTCIceServer): string | undefined;
  export function releaseTurn(ice?: RTCIceServer): void;
  export function phoneIce(peer: RTCPeerConnection, identity: string, purpose: 'chat'|'desktop', path: 'p2p'|'turn'|'lan'): {
    gather(signal: AbortSignal): Promise<{ mappedPort?: number; mappedIP?: string; mappings?: Array<{mappedIP: string; mappedPort: number}> }>;
    trickle4(token: unknown, signal: AbortSignal): void;
    report(reason: 'connected'|'failed'|'timeout'): void;
  };
  export function relayOffer(peer: RTCPeerConnection, offer: RTCSessionDescriptionInit, signal: AbortSignal, ice: RTCIceServer): Promise<{offer: RTCSessionDescriptionInit; ports: number[]}>;
  export function relayPorts(peer: RTCPeerConnection, signal: AbortSignal): Promise<number[]>;
  export function turnConfig(identity: string, signal: AbortSignal, purpose?: string): Promise<{ ice: RTCIceServer; expiresAt: number }>;
  export function iceConfig(p2p: boolean, ice?: RTCIceServer, fixedStun?: boolean): RTCConfiguration;
  export function selectedRoute(peer: RTCPeerConnection, socket?: {close():void; ipv6?:boolean}): Promise<"lan" | "p2p" | "turn" | "direct">;
}

declare module "*/public/desktop/picker.js" {
  export function openPicker(trigger: HTMLButtonElement, config: {
    title: string;
    closeLabel: string;
    value: string;
    options: readonly { value: string; label: string; disabled?: boolean; detail?: string }[];
    onValueChange: (value: string) => void;
  }): () => void;
}
