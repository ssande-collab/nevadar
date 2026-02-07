import React, { useState, useEffect, useCallback, useRef } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality, FunctionDeclaration, Type } from '@google/genai';
import { Category, MenuItem, CartItem, Order } from './types';
import { MENU_ITEMS, CATEGORIES } from './constants';

// --- Funciones de Utilidad ---
function encode(bytes: Uint8Array) {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) { binary += String.fromCharCode(bytes[i]); }
  return btoa(binary);
}

function decode(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) { bytes[i] = binaryString.charCodeAt(i); }
  return bytes;
}

const normalizeText = (text: string) => {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
};

async function decodeAudioData(data: Uint8Array, ctx: AudioContext, sampleRate: number, numChannels: number): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);
  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

const WEBHOOKS = {
  CREATED: 'https://n8n-nevada-n8n.rjsdsx.easypanel.host/webhook/397935c2-1cde-4281-89ae-68ed6c39c4a8',
  ACCEPTED: 'https://n8n-nevada-n8n.rjsdsx.easypanel.host/webhook/59bf7612-fcb4-4d78-a4b5-657048b2b48f',
  DELIVERED: 'https://n8n-nevada-n8n.rjsdsx.easypanel.host/webhook/51d0a199-d465-4481-90bf-4dfc99793c4h'
};

// --- Definición de Herramienta para Ramiro ---
const manageOrderTool: FunctionDeclaration = {
  name: "manageOrder",
  description: "Herramienta CRÍTICA para gestionar el pedido. Úsala SIEMPRE que el usuario mencione comida o bebida.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      action: {
        type: Type.STRING,
        enum: ["add", "remove", "confirm"],
        description: "Usa 'add' para añadir comida/bebida, 'remove' para quitar, 'confirm' para finalizar."
      },
      items: {
        type: Type.ARRAY,
        description: "Lista de items. Omitir si es 'confirm'.",
        items: {
          type: Type.OBJECT,
          properties: {
            productName: { type: Type.STRING, description: "Nombre simple del producto (ej: 'vino', 'jamon', 'agua')." },
            quantity: { type: Type.NUMBER, description: "Cantidad numérica." },
            notes: { type: Type.STRING, description: "Cualquier detalle extra." }
          },
          required: ["productName", "quantity"]
        }
      }
    },
    required: ["action"]
  }
};

export default function App() {
  const [view, setView] = useState<'landing' | 'table-select' | 'diners' | 'diners-app' | 'kds'>('landing');
  const [selectedTable, setSelectedTable] = useState<string>('');
  const [dinersCount, setDinersCount] = useState<number>(2);
  const [activeTab, setActiveTab] = useState<'comanda' | 'carta'>('comanda');
  const [selectedCategory, setSelectedCategory] = useState<Category>("Todos");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [currentTime, setCurrentTime] = useState('');

  // Estados para Ramiro
  const [isRamiroActive, setIsRamiroActive] = useState(false);
  const [ramiroStatus, setRamiroStatus] = useState<'disconnected' | 'connecting' | 'listening' | 'speaking'>('disconnected');
  const [ramiroText, setRamiroText] = useState('Pulse para hablar con Ramiro');
  
  // Estados para Seguridad Cocina
  const [showKitchenModal, setShowKitchenModal] = useState(false);
  const [kitchenPin, setKitchenPin] = useState('');
  const [pinError, setPinError] = useState(false);

  // Refs
  const cartRef = useRef(cart);
  useEffect(() => { cartRef.current = cart; }, [cart]);

  // Refs Audio
  const audioContextRef = useRef<AudioContext | null>(null);
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef(0);
  const sourcesRef = useRef(new Set<AudioBufferSourceNode>());

  useEffect(() => {
    const t = setInterval(() => setCurrentTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })), 1000);
    return () => clearInterval(t);
  }, []);

  // --- Lógica de Pedidos ---
  const triggerWebhook = useCallback(async (order: Order, type: keyof typeof WEBHOOKS) => {
    const payload = {
      Numero_Pedido: order.id,
      Numero_Mesa: order.table,
      Pedido: order.items.map(i => `${i.quantity}x ${i.menuItem.name}`).join(', '),
      Hora_Pedido: order.timestamp,
      Hora_Aceptado: order.acceptedAt || '',
      Hora_Entrega: order.deliveredAt || '',
      Estado: order.status,
      Notas_especiales: order.items.map(i => i.note || '').filter(n => n).join(' | '),
      Comensales: order.diners,
      Total_Pedido: `${order.total.toFixed(2)}€`
    };
    try {
      await fetch(WEBHOOKS[type], { method: 'POST', mode: 'no-cors', body: JSON.stringify(payload) });
    } catch (e) { console.error(e); }
  }, []);

  const confirmOrder = useCallback(async () => {
    if (cartRef.current.length === 0) return;
    const order: Order = {
      id: Math.random().toString(36).substr(2, 6).toUpperCase(),
      table: selectedTable,
      items: [...cartRef.current],
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: 'Nuevo',
      total: cartRef.current.reduce((a, c) => a + c.menuItem.price * c.quantity, 0),
      diners: dinersCount
    };
    setOrders(prev => [order, ...prev]);
    setCart([]);
    triggerWebhook(order, 'CREATED');
  }, [selectedTable, dinersCount, triggerWebhook]);

  const confirmOrderRef = useRef(confirmOrder);
  useEffect(() => { confirmOrderRef.current = confirmOrder; }, [confirmOrder]);

  const updateStatus = (id: string) => {
    const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setOrders(prev => prev.map(o => {
      if (o.id === id) {
        if (o.status === 'Nuevo') {
          const updated = { ...o, status: 'Cocinando' as const, acceptedAt: now };
          triggerWebhook(updated, 'ACCEPTED');
          return updated;
        }
        if (o.status === 'Cocinando') {
          const updated = { ...o, status: 'Completado' as const, deliveredAt: now };
          triggerWebhook(updated, 'DELIVERED');
          return updated;
        }
      }
      return o;
    }));
  };

  const handleKitchenAccess = () => {
    if (kitchenPin === '1234') {
        setShowKitchenModal(false);
        setKitchenPin('');
        setPinError(false);
        setView('kds');
    } else {
        setPinError(true);
        setKitchenPin('');
    }
  };

  // --- Lógica de Ramiro (Gemini Live) ---
  const stopRamiro = () => {
    setIsRamiroActive(false);
    setRamiroStatus('disconnected');
    setRamiroText('Pulse para hablar con Ramiro');
    
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') audioContextRef.current.close();
    if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') outputAudioContextRef.current.close();
    
    for (const s of sourcesRef.current) { try { s.stop(); } catch(e) {} }
    sourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  };

  const startRamiro = async () => {
    if (ramiroStatus === 'connecting') return;
    
    // OBTENCIÓN DE CLAVE PÚBLICA (Variables de entorno)
    const apiKey = process.env.API_KEY;

    if (!apiKey) {
        alert("⚠️ CONFIGURACIÓN NECESARIA:\n\nLa App no encuentra la 'API_KEY'.\n\nSi estás en Vercel, añade la variable de entorno 'API_KEY' en Project Settings.");
        return;
    }

    try {
        setIsRamiroActive(true);
        setRamiroStatus('connecting');
        setRamiroText('Conectando con la central...');
        
        const ai = new GoogleGenAI({ apiKey });
        
        // Configuración de Audio ROBUSTA
        const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
        outputAudioContextRef.current = new AudioContextClass({ sampleRate: 24000 }); // Salida
        audioContextRef.current = new AudioContextClass(); // Entrada

        // IMPORTANTE: Resume forzado tras interacción del usuario
        await audioContextRef.current.resume();
        await outputAudioContextRef.current.resume();

        const stream = await navigator.mediaDevices.getUserMedia({ 
            audio: { 
              echoCancellation: true, 
              noiseSuppression: true, 
              autoGainControl: true
            } 
        });

        const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        callbacks: {
            onopen: () => {
                setRamiroStatus('listening');
                setRamiroText('Ramiro le escucha...');
                
                if (!audioContextRef.current) return;
                
                const source = audioContextRef.current.createMediaStreamSource(stream);
                const scriptProcessor = audioContextRef.current.createScriptProcessor(4096, 1, 1);
                
                scriptProcessor.onaudioprocess = (e) => {
                    if (!audioContextRef.current) return;
                    const inputData = e.inputBuffer.getChannelData(0);
                    
                    const int16 = new Int16Array(inputData.length);
                    for (let i = 0; i < inputData.length; i++) { 
                        let s = Math.max(-1, Math.min(1, inputData[i]));
                        int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                    }
                    
                    const pcmBlob = { 
                        data: encode(new Uint8Array(int16.buffer)), 
                        mimeType: `audio/pcm;rate=${audioContextRef.current.sampleRate}` 
                    };
                    
                    sessionPromise.then(s => s.sendRealtimeInput({ media: pcmBlob })).catch(console.error);
                };
                
                source.connect(scriptProcessor);
                scriptProcessor.connect(audioContextRef.current.destination);
            },
            onmessage: async (message: LiveServerMessage) => {
                // Herramientas (Pedidos)
                if (message.toolCall) {
                    setRamiroText('Procesando pedido...');
                    const responses = [];
                    for (const fc of message.toolCall.functionCalls) {
                        if (fc.name === 'manageOrder') {
                            const args = fc.args as any;
                            let result = "OK";

                            if (args.action === 'confirm') {
                                if (cartRef.current.length > 0) {
                                    setRamiroText("Confirmando...");
                                    await confirmOrderRef.current();
                                    result = "Pedido confirmado y enviado a cocina.";
                                } else {
                                    result = "Carrito vacío.";
                                }
                            } else if (args.items && Array.isArray(args.items)) {
                                const newItems = [...cartRef.current];
                                let addedNames = [];

                                args.items.forEach((reqItem: any) => {
                                    if (!reqItem?.productName || typeof reqItem.productName !== 'string') return;
                                    
                                    const reqName = normalizeText(reqItem.productName);
                                    // Búsqueda flexible
                                    const menuMatch = MENU_ITEMS.find(m => {
                                        const mName = normalizeText(m.name);
                                        return mName.includes(reqName) || reqName.includes(mName);
                                    });
                                    
                                    if (menuMatch) {
                                        const qty = reqItem.quantity || 1;
                                        const idx = newItems.findIndex(i => i.menuItem.id === menuMatch.id);
                                        
                                        if (args.action === 'remove') {
                                            if (idx !== -1) {
                                                newItems[idx].quantity -= qty;
                                                if (newItems[idx].quantity <= 0) newItems.splice(idx, 1);
                                            }
                                        } else { // add
                                            if (idx !== -1) {
                                                newItems[idx].quantity += qty;
                                            } else {
                                                newItems.push({ menuItem: menuMatch, quantity: qty, note: reqItem.notes });
                                            }
                                            addedNames.push(menuMatch.name);
                                        }
                                    }
                                });

                                setCart(newItems);
                                result = addedNames.length > 0 
                                    ? `Añadido: ${addedNames.join(', ')}` 
                                    : "No encontré ese producto exacto, pregunta de nuevo.";
                                setRamiroText(result);
                            }
                            responses.push({ id: fc.id, name: fc.name, response: { result: result } });
                        }
                    }
                    sessionPromise.then(s => s.sendToolResponse({ functionResponses: responses }));
                }

                // Audio Salida
                const audioBase64 = message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
                if (audioBase64 && outputAudioContextRef.current) {
                    setRamiroStatus('speaking');
                    try {
                        const ctx = outputAudioContextRef.current;
                        const startTime = Math.max(ctx.currentTime, nextStartTimeRef.current);
                        
                        const buffer = await decodeAudioData(decode(audioBase64), ctx, 24000, 1);
                        const source = ctx.createBufferSource();
                        source.buffer = buffer;
                        source.connect(ctx.destination);
                        
                        source.start(startTime);
                        nextStartTimeRef.current = startTime + buffer.duration;
                        sourcesRef.current.add(source);
                        
                        source.onended = () => {
                            sourcesRef.current.delete(source);
                            if (sourcesRef.current.size === 0) setRamiroStatus('listening');
                        };
                    } catch (err) { console.error("Audio decode error", err); }
                }

                if (message.serverContent?.interrupted) {
                    for (const s of sourcesRef.current) try { s.stop(); } catch(e){}
                    sourcesRef.current.clear();
                    nextStartTimeRef.current = 0;
                    setRamiroStatus('listening');
                }
            },
            onclose: () => stopRamiro(),
            onerror: (e) => { 
                console.error("Gemini Error:", e);
                setRamiroText("Conexión perdida.");
                stopRamiro();
            }
        },
        config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
            tools: [{ functionDeclarations: [manageOrderTool] }],
            systemInstruction: `
            Eres RAMIRO, camarero experto.
            CARTA DISPONIBLE: ${MENU_ITEMS.map(i => i.name).join(', ')}.
            
            REGLA DE ORO:
            Si el usuario dice algo que suena a comida o bebida (ej: "un vino", "ponme jamón"), EJECUTA INMEDIATAMENTE 'manageOrder' con action='add'.
            NO preguntes "¿quieres que lo añada?". AÑÁDELO.
            
            Habla poco. Acción rápida.
            `
        }
        });
    } catch (error) {
        console.error("Start Error", error);
        alert("Error al acceder al micrófono o conectar. Revisa permisos.");
        stopRamiro();
    }
  };

  // --- Vistas ---

  if (view === 'landing') return (
    <div className="h-full bg-[#000814] flex flex-col items-center justify-center px-8 text-center relative">
        <div className="mb-8 p-4 rounded-[2.5rem] bg-gradient-to-b from-[#051125] to-[#000814] shadow-[0_0_60px_rgba(0,71,255,0.1)]">
            <img src="https://v3b.fal.media/files/b/tiger/qez6Lf9wm8CQAm5vABT7p.jpg" className="w-32 rounded-2xl" />
        </div>
        <h1 className="font-serif text-3xl text-white mb-2 font-black italic">Nevada</h1>
        <p className="text-[9px] text-gray-500 font-black uppercase tracking-[0.4em] mb-12">Automations</p>
        <div className="w-full space-y-3 max-w-[260px]">
            <button onClick={() => setView('table-select')} className="btn-primary">Entrar</button>
            <button onClick={() => setShowKitchenModal(true)} className="btn-secondary">Cocina</button>
        </div>

        {showKitchenModal && (
            <div className="absolute inset-0 bg-black/90 backdrop-blur-md z-50 flex items-center justify-center p-6 animate-fadeIn">
                <div className="bg-[#111] border border-white/10 p-6 rounded-[2rem] w-full max-w-xs text-center shadow-2xl">
                    <div className="w-12 h-12 bg-white/5 rounded-full flex items-center justify-center mx-auto mb-4 text-gray-400">
                        <i className="fas fa-lock text-xl"></i>
                    </div>
                    <h3 className="text-white font-serif text-xl font-bold mb-1 italic">Acceso Chef</h3>
                    <p className="text-gray-500 text-[9px] uppercase tracking-widest mb-6">Introduce tu código PIN</p>
                    <input type="password" value={kitchenPin} onChange={(e) => { setKitchenPin(e.target.value); setPinError(false); }} className={`w-full bg-black border ${pinError ? 'border-red-500' : 'border-white/20'} rounded-xl px-4 py-4 text-white text-center text-2xl mb-6 tracking-[0.5em] focus:outline-none focus:border-blue-600 font-mono`} placeholder="••••" maxLength={4} inputMode="numeric" />
                    <div className="grid grid-cols-2 gap-3">
                        <button onClick={() => { setShowKitchenModal(false); setKitchenPin(''); }} className="py-4 rounded-xl bg-white/5 text-gray-400 font-black text-[9px] uppercase tracking-widest active:bg-white/10 transition-standard">Cancelar</button>
                        <button onClick={handleKitchenAccess} className="py-4 rounded-xl bg-blue-600 text-white font-black text-[9px] uppercase tracking-widest active:scale-95 transition-standard shadow-lg shadow-blue-900/20">Entrar</button>
                    </div>
                </div>
            </div>
        )}
    </div>
  );

  if (view === 'table-select') return (
    <div className="h-full bg-white flex flex-col items-center justify-center p-8 text-center">
        <button onClick={() => setView('landing')} className="absolute top-10 left-6 text-gray-200 text-xl"><i className="fas fa-chevron-left"></i></button>
        <h2 className="font-serif text-4xl font-black mb-1">Mesa</h2>
        <p className="text-[#0047FF] font-black text-[9px] uppercase tracking-[0.2em] mb-12 italic">Seleccione Ubicación</p>
        <div className="grid grid-cols-2 gap-4 w-full max-w-sm">
            {["01", "02", "03", "04"].map(t => (
                <button key={t} onClick={() => { setSelectedTable(t); setView('diners'); }} className="aspect-square bg-[#fafafa] rounded-[1.75rem] flex flex-col items-center justify-center border border-gray-100 shadow-sm active:scale-95 transition-standard">
                    <span className="text-[8px] font-black uppercase text-gray-300 mb-1 tracking-widest">Nº</span>
                    <span className="text-5xl font-black text-black leading-none">{t}</span>
                </button>
            ))}
        </div>
    </div>
  );

  if (view === 'diners') return (
    <div className="h-full bg-white flex flex-col items-center justify-center p-8 text-center">
        <button onClick={() => setView('table-select')} className="absolute top-10 left-6 text-gray-200 text-xl"><i className="fas fa-chevron-left"></i></button>
        <h2 className="font-serif text-4xl font-black mb-1">Invitados</h2>
        <p className="text-[#0047FF] font-black text-[9px] uppercase tracking-[0.2em] mb-16 italic">Mesa {selectedTable}</p>
        <div className="flex items-center gap-6 mb-20">
            <button onClick={() => setDinersCount(Math.max(1, dinersCount-1))} className="w-12 h-12 rounded-full border border-gray-100 flex items-center justify-center text-xl text-gray-300 active:bg-gray-50"><i className="fas fa-minus"></i></button>
            <span className="text-8xl font-black leading-none text-black tracking-tighter w-24">{dinersCount}</span>
            <button onClick={() => setDinersCount(dinersCount+1)} className="w-12 h-12 rounded-full border border-gray-100 flex items-center justify-center text-xl text-gray-300 active:bg-gray-50"><i className="fas fa-plus"></i></button>
        </div>
        <button onClick={() => setView('diners-app')} className="btn-secondary !bg-black !py-4.5 !max-w-[240px]">
            Empezar
        </button>
    </div>
  );

  if (view === 'kds') return (
    <div className="h-full bg-black flex flex-col text-white">
        <header className="px-6 py-4 border-b border-white/5 flex justify-between items-center bg-[#050505]">
            <button onClick={() => setView('landing')} className="text-gray-400 flex items-center gap-2 text-[10px] font-black uppercase tracking-widest">
                <i className="fas fa-arrow-left"></i> Salir
            </button>
            <span className="font-mono text-[10px] opacity-40 tracking-widest">{currentTime}</span>
        </header>
        <div className="flex-1 overflow-y-auto p-4 space-y-4 no-scrollbar">
            {orders.filter(o => o.status !== 'Completado').length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center opacity-5">
                    <i className="fas fa-utensils text-4xl mb-4"></i>
                    <p className="text-[9px] uppercase font-black tracking-[0.4em]">Sin comandas</p>
                </div>
            ) : (
                orders.filter(o => o.status !== 'Completado').map(o => (
                    <div key={o.id} className="bg-[#0a0a0a] rounded-[1.5rem] border border-white/5 overflow-hidden shadow-2xl">
                        <div className="p-5 bg-[#111] flex justify-between items-center border-b border-white/5">
                            <h2 className="text-2xl font-black italic">Mesa {o.table}</h2>
                            <span className="text-gray-600 font-mono text-[9px] uppercase">{o.timestamp}</span>
                        </div>
                        <div className="p-5 space-y-3">
                            {o.items.map((it, idx) => (
                                <div key={idx} className="flex gap-4 items-center">
                                    <span className="text-blue-600 font-black text-lg leading-none">{it.quantity}x</span>
                                    <p className="text-sm font-bold uppercase tracking-tight text-gray-200">{it.menuItem.name}</p>
                                </div>
                            ))}
                        </div>
                        <div className="px-5 pb-5">
                            <button onClick={() => updateStatus(o.id)} className="w-full py-3 bg-white text-black rounded-lg font-black text-[9px] uppercase tracking-widest active:bg-blue-600 active:text-white transition-standard">
                                {o.status === 'Nuevo' ? 'Confirmar' : 'Entregar'}
                            </button>
                        </div>
                    </div>
                ))
            )}
        </div>
    </div>
  );

  return (
    <div className="h-full flex flex-col bg-white overflow-hidden">
      <header className="px-6 pt-12 pb-6 border-b border-gray-50 flex justify-between items-center bg-white sticky top-0 z-20">
        <div className="flex items-center gap-4">
            <div className="w-11 h-11 bg-black rounded-xl overflow-hidden shadow-xl border border-gray-100 shrink-0">
                <img src="https://v3b.fal.media/files/b/tiger/qez6Lf9wm8CQAm5vABT7p.jpg" className="w-full h-full object-cover" />
            </div>
            <div>
                <h1 className="font-black text-xl uppercase leading-none tracking-tighter mb-0.5">Nevada</h1>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-gray-400 font-black uppercase tracking-widest">
                    Mesa {selectedTable}
                  </span>
                  <span className="opacity-20 text-[10px] text-gray-400">•</span>
                  <span className="text-blue-600 font-black text-[10px] uppercase tracking-widest">{dinersCount} Pax</span>
                </div>
            </div>
        </div>
        <button onClick={() => setView('landing')} className="w-11 h-11 rounded-full bg-[#fcfcfc] flex items-center justify-center text-gray-200 text-lg shadow-sm active:scale-95 transition-standard border border-gray-50"><i className="fas fa-home"></i></button>
      </header>

      <div className="px-6 py-4 flex gap-3 bg-gray-50/50">
        <button onClick={() => setActiveTab('comanda')} className={`flex-1 py-4 rounded-2xl text-[11px] font-black uppercase tracking-widest transition-standard ${activeTab === 'comanda' ? 'bg-white shadow-premium text-black' : 'text-gray-300'}`}>Mi Comanda</button>
        <button onClick={() => setActiveTab('carta')} className={`flex-1 py-4 rounded-2xl text-[11px] font-black uppercase tracking-widest transition-standard ${activeTab === 'carta' ? 'bg-white shadow-premium text-black' : 'text-gray-300'}`}>La Carta</button>
      </div>

      <main className="flex-1 overflow-y-auto px-6 pb-24 no-scrollbar">
        {/* ASISTENTE DE VOZ RAMIRO */}
        <div className="py-4">
            <div className={`relative overflow-hidden bg-gradient-to-br ${isRamiroActive ? 'from-blue-600 to-blue-900' : 'from-gray-900 to-black'} rounded-[2.5rem] p-7 shadow-2xl transition-all duration-500 border border-white/10`}>
                <div className="flex items-center justify-between mb-5">
                    <div className="flex items-center gap-4">
                        <div className={`w-14 h-14 rounded-full flex items-center justify-center backdrop-blur-md transition-all ${isRamiroActive ? 'bg-white/20 scale-110 shadow-[0_0_20px_rgba(255,255,255,0.3)]' : 'bg-white/5'}`}>
                            {ramiroStatus === 'speaking' ? (
                                <div className="flex gap-1 items-center h-4">
                                    {[1,2,3].map(i => <div key={i} className="w-1 bg-white animate-bounce" style={{height: '100%', animationDelay: i*0.1+'s'}}></div>)}
                                </div>
                            ) : (
                                <i className={`fas fa-microphone-alt ${isRamiroActive ? 'text-white' : 'text-blue-500'} text-2xl`}></i>
                            )}
                        </div>
                        <div>
                            <h4 className="text-white font-black text-[11px] uppercase tracking-[0.3em]">Asistente Ramiro</h4>
                            <p className="text-white/40 text-[9px] font-black uppercase tracking-widest">
                                {ramiroStatus === 'connecting' ? 'Conectando...' : 
                                 ramiroStatus === 'speaking' ? 'Hablando...' : 
                                 isRamiroActive ? 'Escuchando...' : 'Pulse para iniciar'}
                            </p>
                        </div>
                    </div>
                    {isRamiroActive && (
                        <div className="flex gap-1.5 items-end h-8">
                            {[1,2,3,4,5].map(i => (
                                <div key={i} className={`w-1.5 bg-blue-400 rounded-full animate-bounce`} style={{ height: `${20 + Math.random()*60}%`, animationDuration: `${0.5 + Math.random()}s` }}></div>
                            ))}
                        </div>
                    )}
                </div>
                
                <p className="text-white text-[13px] font-medium mb-8 leading-relaxed italic opacity-80 h-10 flex items-center line-clamp-2">
                    "{ramiroText}"
                </p>

                <button 
                  onClick={isRamiroActive ? stopRamiro : startRamiro}
                  disabled={ramiroStatus === 'connecting'}
                  className={`w-full py-5 ${isRamiroActive ? 'bg-white/10 text-white border border-white/20' : 'bg-blue-600 text-white'} rounded-2xl font-black text-[11px] uppercase tracking-[0.3em] transition-all active:scale-95 shadow-xl flex items-center justify-center gap-3 disabled:opacity-50`}
                >
                    {isRamiroActive ? 'Finalizar Sesión' : 'Pedir con Ramiro'}
                </button>
            </div>
        </div>

        {activeTab === 'comanda' ? (
            <div className="py-2">
                <div className="bg-white rounded-[1.75rem] border border-gray-50 shadow-premium p-6 text-center">
                    <h3 className="font-serif text-3xl font-black mb-1 leading-none">Mi Pedido</h3>
                    <p className="text-[9px] text-blue-600 font-black uppercase tracking-[0.2em] mb-8 italic">Detalles de la comanda</p>
                    
                    {cart.length === 0 ? (
                        <div className="py-12 flex flex-col items-center opacity-10">
                            <img src="https://v3b.fal.media/files/b/tiger/qez6Lf9wm8CQAm5vABT7p.jpg" className="w-16 grayscale mb-3" />
                            <p className="text-[10px] uppercase font-black tracking-[0.3em]">Cesta Vacía</p>
                        </div>
                    ) : (
                        <div className="space-y-4 text-left">
                            <div className="max-h-[340px] overflow-y-auto no-scrollbar pr-1">
                                {cart.map((item, idx) => (
                                    <div key={idx} className="flex justify-between items-center border-b border-gray-50 py-4 last:border-0">
                                        <div className="flex gap-4 items-center">
                                            <span className="text-blue-600 font-black text-2xl">x{item.quantity}</span>
                                            <p className="text-[14px] font-black uppercase tracking-tight text-gray-800 truncate max-w-[160px]">{item.menuItem.name}</p>
                                        </div>
                                        <button onClick={() => setCart(prev => prev.filter((_, i) => i !== idx))} className="text-gray-200 active:text-red-500 transition-standard p-2"><i className="fas fa-times-circle text-2xl"></i></button>
                                    </div>
                                ))}
                            </div>
                            <div className="pt-6 flex justify-between items-center border-t border-gray-100">
                                <div className="flex flex-col">
                                    <span className="text-[10px] text-gray-300 font-black uppercase tracking-widest mb-0.5">Total</span>
                                    <span className="text-3xl font-black tracking-tighter leading-none">{cart.reduce((a,c)=>a+c.menuItem.price*c.quantity, 0).toFixed(2)}€</span>
                                </div>
                                <button onClick={confirmOrder} className="bg-black text-white px-10 py-4 rounded-xl font-black text-[11px] uppercase tracking-widest active:scale-95 transition-standard shadow-lg">Enviar</button>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        ) : (
            <div className="space-y-4 pt-5">
                <div className="flex gap-2.5 overflow-x-auto no-scrollbar pb-1">
                    {CATEGORIES.map(c => (
                        <button key={c} onClick={() => setSelectedCategory(c)} className={`px-6 py-3 rounded-full text-[10px] font-black uppercase tracking-widest transition-standard whitespace-nowrap ${selectedCategory === c ? 'bg-black text-white shadow-md scale-105' : 'bg-white text-gray-300 border border-gray-100 shadow-sm'}`}>
                            {c}
                        </button>
                    ))}
                </div>
                <div className="grid grid-cols-1 gap-3.5">
                    {MENU_ITEMS.filter(i => selectedCategory === "Todos" || i.category === selectedCategory).map(item => (
                        <div key={item.id} className="card-menu flex gap-4 items-center active:bg-gray-50 transition-standard">
                            <div className="w-20 h-20 rounded-xl overflow-hidden shadow-sm shrink-0 border border-gray-50">
                                <img src={item.image} className="w-full h-full object-cover" />
                            </div>
                            <div className="flex-1 py-0.5 flex flex-col justify-between min-w-0">
                                <div className="mb-1">
                                    <h3 className="text-[13px] font-black uppercase mb-0.5 text-gray-900 truncate">{item.name}</h3>
                                    <p className="text-[9px] text-gray-400 font-medium line-clamp-1 italic leading-tight">{item.description}</p>
                                </div>
                                <div className="flex justify-between items-end">
                                    <span className="text-lg font-black text-black tracking-tight">{item.price.toFixed(2)}€</span>
                                    <button 
                                        onClick={() => setCart(prev => {
                                            const ex = prev.find(p => p.menuItem.id === item.id);
                                            if (ex) return prev.map(p => p.menuItem.id === item.id ? {...p, quantity: p.quantity+1} : p);
                                            return [...prev, { menuItem: item, quantity: 1 }];
                                        })} 
                                        className="w-10 h-10 rounded-lg bg-[#fcfcfc] flex items-center justify-center text-gray-300 active:bg-black active:text-white transition-standard border border-gray-100 shadow-sm"
                                    >
                                        <i className="fas fa-plus text-[12px]"></i>
                                    </button>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        )}
      </main>
    </div>
  );
}