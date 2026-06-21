import { CRTRenderer } from './renderer';
import { AudioManager } from './audio';
import { KnobController, type KnobParam } from './knobs';
import {
  findBestSignalMatch,
  getSignalColor,
  WeatherSystem,
  lerp,
  clamp,
  type SignalMatch
} from './signal';
import type { Signal, SignalsData, TunerState, WeatherOffset } from './types';

class Game {
  private renderer: CRTRenderer | null = null;
  private audioManager: AudioManager;
  private knobController: KnobController | null = null;
  private weatherSystem: WeatherSystem | null = null;

  private signals: Signal[] = [];
  private tuner: TunerState = { vhf: 100, uhf: 400, antenna: 180 };
  private weatherOffset: WeatherOffset = { vhfShift: 0, uhfShift: 0, antennaShift: 0 };
  private currentMatch: SignalMatch = { signal: null, strength: 0, vhfMatch: 0, uhfMatch: 0, antennaMatch: 0 };

  private smoothedStrength: number = 0;
  private smoothedDistortion: number = 1;
  private smoothedStatic: number = 1;
  private smoothedVhsTint: number = 0;
  private smoothedSignalColor: [number, number, number] = [0.08, 0.08, 0.1];

  private foundSignals: Set<string> = new Set();
  private signalOverlayActive: boolean = false;
  private binaryStream: string = '';
  private binaryTimer: number = 0;

  private vhsTrackingActive: boolean = false;
  private trackingValue: number = 0;
  private smoothedTrackingValue: number = 0;
  private isDraggingTracking: boolean = false;
  private vhsTimecodeElapsed: number = 0;
  private vhsStartTime: number = 0;

  private elements: {
    signalFill: HTMLElement;
    signalOverlay: HTMLElement;
    signalName: HTMLElement;
    signalDescription: HTMLElement;
    binaryStream: HTMLElement;
    foundCount: HTMLElement;
    audioToggle: HTMLButtonElement;
    vhsTrackingOverlay: HTMLElement;
    vhsTimecode: HTMLElement;
    trackingBar: HTMLElement;
    trackingIndicator: HTMLElement;
    trackingValue: HTMLElement;
  };

  constructor() {
    this.audioManager = new AudioManager();
    this.elements = this.getElements();
  }

  private getElements() {
    const get = (id: string): HTMLElement => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Element not found: ${id}`);
      return el;
    };

    return {
      signalFill: get('signalFill'),
      signalOverlay: get('signalOverlay'),
      signalName: get('signalOverlay').querySelector('.signal-name') as HTMLElement,
      signalDescription: get('signalOverlay').querySelector('.signal-description') as HTMLElement,
      binaryStream: get('signalOverlay').querySelector('.binary-stream') as HTMLElement,
      foundCount: get('foundCount'),
      audioToggle: get('audioToggle') as HTMLButtonElement,
      vhsTrackingOverlay: get('vhsTrackingOverlay'),
      vhsTimecode: get('vhsTimecode'),
      trackingBar: get('trackingBar'),
      trackingIndicator: get('trackingIndicator'),
      trackingValue: get('trackingValue')
    };
  }

  async init(): Promise<void> {
    try {
      const signalsData = await this.loadSignals();
      this.signals = signalsData.signals;
      this.weatherSystem = new WeatherSystem(signalsData.weatherConfig);
    } catch (e) {
      console.error('Failed to load signals:', e);
      return;
    }

    const canvas = document.getElementById('glCanvas') as HTMLCanvasElement;
    this.renderer = new CRTRenderer(canvas);

    this.knobController = new KnobController([
      {
        param: 'vhf',
        element: document.getElementById('vhfKnob')!,
        valueElement: document.getElementById('vhfValue')!,
        min: 0,
        max: 250,
        initialValue: 100,
        sensitivity: 0.8
      },
      {
        param: 'uhf',
        element: document.getElementById('uhfKnob')!,
        valueElement: document.getElementById('uhfValue')!,
        min: 100,
        max: 800,
        initialValue: 400,
        sensitivity: 1.2
      },
      {
        param: 'antenna',
        element: document.getElementById('antennaKnob')!,
        valueElement: document.getElementById('antennaValue')!,
        min: 0,
        max: 360,
        initialValue: 180,
        sensitivity: 1.5
      }
    ], (param: KnobParam, value: number) => {
      this.tuner[param] = value;
    });

    this.elements.audioToggle.addEventListener('click', async () => {
      if (!this.audioManager['isInitialized']) {
        await this.audioManager.init();
      }
      this.audioManager.resume();
      const enabled = this.audioManager.toggle();
      this.elements.audioToggle.classList.toggle('active', enabled);
    });

    window.addEventListener('resize', () => {
      this.renderer?.resize();
    });

    this.setupTrackingBar();

    void this.knobController;

    this.animate();
  }

  private async loadSignals(): Promise<SignalsData> {
    const response = await fetch('/signals.json');
    if (!response.ok) throw new Error('Failed to load signals');
    return response.json();
  }

  private setupTrackingBar(): void {
    const bar = this.elements.trackingBar;

    const updateTrackingFromEvent = (clientX: number): void => {
      const rect = bar.getBoundingClientRect();
      const x = clientX - rect.left;
      const percent = clamp(x / rect.width, 0, 1);
      this.trackingValue = (percent - 0.5) * 2;
      this.updateTrackingIndicator();
    };

    bar.addEventListener('mousedown', (e: MouseEvent) => {
      if (!this.vhsTrackingActive) return;
      this.isDraggingTracking = true;
      updateTrackingFromEvent(e.clientX);
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e: MouseEvent) => {
      if (!this.isDraggingTracking) return;
      updateTrackingFromEvent(e.clientX);
    });

    window.addEventListener('mouseup', () => {
      this.isDraggingTracking = false;
    });

    bar.addEventListener('touchstart', (e: TouchEvent) => {
      if (!this.vhsTrackingActive) return;
      this.isDraggingTracking = true;
      const touch = e.touches[0];
      updateTrackingFromEvent(touch.clientX);
      e.preventDefault();
    });

    window.addEventListener('touchmove', (e: TouchEvent) => {
      if (!this.isDraggingTracking) return;
      const touch = e.touches[0];
      updateTrackingFromEvent(touch.clientX);
    });

    window.addEventListener('touchend', () => {
      this.isDraggingTracking = false;
    });

    this.updateTrackingIndicator();
  }

  private updateTrackingIndicator(): void {
    const percent = (this.trackingValue + 1) / 2;
    this.elements.trackingIndicator.style.left = `${percent * 100}%`;
    const displayValue = Math.round(this.trackingValue * 100);
    this.elements.trackingValue.textContent = displayValue > 0 ? `+${displayValue}` : `${displayValue}`;
  }

  private formatTimecode(seconds: number): string {
    const totalMs = Math.floor(seconds * 1000);
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const f = Math.floor((totalMs % 1000) / 33.33);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
  }

  private updateVhsTracking(deltaTime: number): void {
    const isVhsSignal = this.currentMatch.signal?.id === 'signal_04';
    const shouldActivate = isVhsSignal && this.smoothedStrength > 0.6;

    if (shouldActivate !== this.vhsTrackingActive) {
      this.vhsTrackingActive = shouldActivate;
      this.elements.vhsTrackingOverlay.classList.toggle('active', shouldActivate);

      if (shouldActivate) {
        this.vhsStartTime = performance.now();
        this.trackingValue = (Math.random() - 0.5) * 0.6;
        this.updateTrackingIndicator();
      }
    }

    if (this.vhsTrackingActive) {
      this.vhsTimecodeElapsed = (performance.now() - this.vhsStartTime) / 1000;
      this.elements.vhsTimecode.textContent = this.formatTimecode(this.vhsTimecodeElapsed);

      this.smoothedTrackingValue = lerp(this.smoothedTrackingValue, this.trackingValue, 0.15);
    } else {
      this.smoothedTrackingValue = lerp(this.smoothedTrackingValue, 0, 0.1);
    }
  }

  private updateSignalMatch(): void {
    this.currentMatch = findBestSignalMatch(this.tuner, this.signals, this.weatherOffset);
  }

  private updateSmoothing(): void {
    const targetStrength = this.currentMatch.strength;
    this.smoothedStrength = lerp(this.smoothedStrength, targetStrength, 0.12);

    const targetDistortion = 1 - this.smoothedStrength * 0.85;
    this.smoothedDistortion = lerp(this.smoothedDistortion, targetDistortion, 0.1);

    const targetStatic = 1 - this.smoothedStrength * 0.7;
    this.smoothedStatic = lerp(this.smoothedStatic, targetStatic, 0.15);

    const targetVhsTint = this.smoothedStrength > 0.4 ? this.smoothedStrength : 0;
    this.smoothedVhsTint = lerp(this.smoothedVhsTint, targetVhsTint, 0.08);

    const targetColor = getSignalColor(this.currentMatch.signal, this.smoothedStrength);
    this.smoothedSignalColor = [
      lerp(this.smoothedSignalColor[0], targetColor[0], 0.1),
      lerp(this.smoothedSignalColor[1], targetColor[1], 0.1),
      lerp(this.smoothedSignalColor[2], targetColor[2], 0.1)
    ];
  }

  private updateUI(): void {
    const fillPercent = Math.min(100, this.smoothedStrength * 100);
    this.elements.signalFill.style.width = `${fillPercent.toFixed(1)}%`;

    const shouldShowOverlay = this.smoothedStrength > 0.7;
    if (shouldShowOverlay !== this.signalOverlayActive) {
      this.signalOverlayActive = shouldShowOverlay;
      this.elements.signalOverlay.classList.toggle('active', shouldShowOverlay);

      if (shouldShowOverlay && this.currentMatch.signal) {
        const signal = this.currentMatch.signal;
        this.elements.signalName.textContent = signal.name;
        this.elements.signalDescription.textContent = signal.description;
        this.binaryStream = signal.fragmentPath;

        if (!this.foundSignals.has(signal.id)) {
          this.foundSignals.add(signal.id);
          this.elements.foundCount.textContent = `Signals found: ${this.foundSignals.size} / ${this.signals.length}`;
        }
      }
    }

    this.binaryTimer += 1;
    if (this.binaryTimer > 3 && this.signalOverlayActive) {
      this.binaryTimer = 0;
      const len = this.binaryStream.length;
      const extra = Math.floor(Math.random() * 12) + 4;
      let display = this.binaryStream;
      for (let i = 0; i < extra; i++) {
        display += Math.random() > 0.5 ? '1' : '0';
      }
      this.elements.binaryStream.textContent = display.substring(0, Math.min(len + extra, 80));
    }
  }

  private lastFrameTime: number = performance.now();

  private animate(): void {
    const now = performance.now();
    const deltaTime = (now - this.lastFrameTime) / 1000;
    this.lastFrameTime = now;

    if (this.weatherSystem) {
      const weatherResult = this.weatherSystem.update();
      this.weatherOffset = weatherResult.offset;
      this.updateSignalMatch();
      this.updateSmoothing();
      this.updateVhsTracking(deltaTime);

      const trackingAbs = Math.abs(this.smoothedTrackingValue);
      const jitterAmount = trackingAbs > 0.15
        ? trackingAbs * (0.5 + Math.sin(now * 0.01) * 0.3)
        : 0;

      if (this.renderer) {
        this.renderer.render({
          signalStrength: this.smoothedStrength,
          staticAmount: this.smoothedStatic,
          distortionAmount: this.smoothedDistortion,
          vhsTint: this.smoothedVhsTint,
          signalColor: this.smoothedSignalColor,
          rainIntensity: weatherResult.rainIntensity,
          flash: weatherResult.flash,
          trackingOffset: this.smoothedTrackingValue,
          jitterAmount: jitterAmount
        });
      }

      this.audioManager.setNoiseIntensity(this.smoothedStrength);
      if (this.currentMatch.signal && this.smoothedStrength > 0.3) {
        const baseFreq = this.currentMatch.signal.id === 'signal_01' ? 220
          : this.currentMatch.signal.id === 'signal_02' ? 440
          : this.currentMatch.signal.id === 'signal_03' ? 660
          : 330;
        const wobble = Math.sin(now * 0.008) * 15 + trackingAbs * Math.sin(now * 0.05) * 10;
        this.audioManager.setSignalTone(baseFreq + wobble, this.smoothedStrength);
      } else {
        this.audioManager.setSignalTone(0, 0);
      }
      this.audioManager.update();

      this.updateUI();
    }

    requestAnimationFrame(() => this.animate());
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  const game = new Game();
  await game.init();
});
