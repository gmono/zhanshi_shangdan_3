import { createContext, useContext } from 'react';
import type { Rpc } from './rpcClient';
export interface Transport { rpc: Rpc; subscribe: (topic: string, listener: (value: unknown) => void) => () => void }
export const TransportContext = createContext<Transport | null>(null);
export const useTransport = () => useContext(TransportContext);
