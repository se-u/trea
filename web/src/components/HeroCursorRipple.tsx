import React, { useEffect, useRef } from "react";

interface HeroCursorRippleProps {
  containerRef: React.RefObject<HTMLElement>;
  imageSrc: string;
  enabled?: boolean;
}

interface RippleImpulse {
  x: number;
  y: number;
  born: number;
  strength: number;
}

const MAX_RIPPLES = 10;
const RIPPLE_LIFETIME_MS = 1150;

const VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vUv.y = 1.0 - vUv.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uRes;
uniform vec2 uImgSize;
uniform vec4 uRipples[${MAX_RIPPLES}]; // x, y (px), age (0..1), strength
uniform int uCount;
uniform vec4 uPointer; // x, y (px), velocityNorm (0..1), active (0..1)

vec2 coverUv(vec2 uv) {
  float ca = uRes.x / max(uRes.y, 1.0);
  float ia = uImgSize.x / max(uImgSize.y, 1.0);
  vec2 scale = vec2(1.0);
  vec2 offset = vec2(0.0);
  if (ca > ia) {
    scale.y = ia / ca;
    offset.y = (1.0 - scale.y) * 0.2;
  } else {
    scale.x = ca / ia;
    offset.x = (1.0 - scale.x) * 0.5;
  }
  return offset + uv * scale;
}

void main() {
  vec2 px = vUv * uRes;
  vec2 totalDisp = vec2(0.0);

  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    if (i >= uCount) break;
    vec4 rp = uRipples[i];
    float age = clamp(rp.z, 0.0, 1.0);
    float str = rp.w;
    vec2 diff = px - rp.xy;
    float dist = length(diff);
    vec2 dir = dist > 0.001 ? diff / dist : vec2(0.0);

    float radius = 16.0 + age * (190.0 + str * 110.0);
    float bandWidth = 26.0 + age * 28.0;
    float wave = exp(-pow((dist - radius) / bandWidth, 2.0));
    float crest = sin((dist - radius) * 0.075);
    float fade = pow(1.0 - age, 1.85) * str;

    totalDisp += dir * (wave * crest * 18.0 + wave * 8.0) * fade;
  }

  if (uPointer.w > 0.001) {
    vec2 pDiff = px - uPointer.xy;
    float pDist = length(pDiff);
    vec2 pDir = pDist > 0.001 ? pDiff / pDist : vec2(0.0);
    float lens = exp(-pow(pDist / 115.0, 2.0));
    totalDisp += pDir * lens * (7.0 + uPointer.z * 11.0) * uPointer.w;
  }

  vec2 uvG = coverUv(clamp((px + totalDisp) / uRes, 0.001, 0.999));
  vec2 uvR = coverUv(clamp((px + totalDisp * 1.24) / uRes, 0.001, 0.999));
  vec2 uvB = coverUv(clamp((px + totalDisp * 0.76) / uRes, 0.001, 0.999));

  float r = texture(uTex, uvR).r;
  float g = texture(uTex, uvG).g;
  float b = texture(uTex, uvB).b;
  fragColor = vec4(r, g, b, 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function HeroCursorRipple({ containerRef, imageSrc, enabled = true }: HeroCursorRippleProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const enabledRef = useRef(enabled);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }

    const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, powerPreference: "low-power" });
    if (!gl) return;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const program = gl.createProgram();
    if (!program) return;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return;
    }

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    let disposed = false;
    let imgReady = false;
    let imgW = 1920;
    let imgH = 1080;

    const img = new Image();
    img.src = imageSrc;
    img.onload = () => {
      if (disposed) return;
      imgW = img.naturalWidth || 1920;
      imgH = img.naturalHeight || 1080;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      imgReady = true;
    };

    const uRes = gl.getUniformLocation(program, "uRes");
    const uImgSize = gl.getUniformLocation(program, "uImgSize");
    const uRipples = gl.getUniformLocation(program, "uRipples");
    const uCount = gl.getUniformLocation(program, "uCount");
    const uPointer = gl.getUniformLocation(program, "uPointer");

    const ripples: RippleImpulse[] = [];
    const rippleBuf = new Float32Array(MAX_RIPPLES * 4);
    let rafId = 0;
    let lastX = -9999;
    let lastY = -9999;
    let lastSpawnAt = 0;
    let pointerX = 0;
    let pointerY = 0;
    let pointerVel = 0;
    let pointerActive = 0;
    let lastMoveAt = 0;

    const syncCanvasSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, Math.floor(canvas.clientWidth * dpr));
      const ch = Math.max(1, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const render = (now: number) => {
      rafId = 0;
      if (disposed || !imgReady) return;

      syncCanvasSize();

      for (let i = ripples.length - 1; i >= 0; i--) {
        if (now - ripples[i].born >= RIPPLE_LIFETIME_MS) {
          ripples.splice(i, 1);
        }
      }

      const idleMs = now - lastMoveAt;
      if (idleMs > 90) {
        pointerVel *= 0.88;
        pointerActive *= 0.9;
      }

      if (ripples.length === 0 && pointerActive < 0.015) {
        pointerActive = 0;
        pointerVel = 0;
        canvas.style.opacity = "0";
        return;
      }

      canvas.style.opacity = "1";
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);

      const cssW = Math.max(1, canvas.clientWidth);
      const cssH = Math.max(1, canvas.clientHeight);
      gl.uniform2f(uRes, cssW, cssH);
      gl.uniform2f(uImgSize, imgW, imgH);

      const count = Math.min(ripples.length, MAX_RIPPLES);
      for (let i = 0; i < count; i++) {
        const rp = ripples[i];
        rippleBuf[i * 4] = rp.x;
        rippleBuf[i * 4 + 1] = rp.y;
        rippleBuf[i * 4 + 2] = (now - rp.born) / RIPPLE_LIFETIME_MS;
        rippleBuf[i * 4 + 3] = rp.strength;
      }

      gl.uniform4fv(uRipples, rippleBuf);
      gl.uniform1i(uCount, count);
      gl.uniform4f(uPointer, pointerX, pointerY, pointerVel, pointerActive);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      rafId = window.requestAnimationFrame(render);
    };

    const scheduleFrame = () => {
      if (!rafId && !disposed) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (!enabledRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;

      const now = performance.now();
      const dx = lastX === -9999 ? 0 : x - lastX;
      const dy = lastY === -9999 ? 0 : y - lastY;
      const dist = Math.hypot(dx, dy);

      pointerX = x;
      pointerY = y;
      pointerActive = Math.min(1, pointerActive + 0.35);
      pointerVel = Math.min(1, dist / 42);
      lastMoveAt = now;

      if (dist >= 26 || (dist >= 8 && now - lastSpawnAt >= 75)) {
        lastX = x;
        lastY = y;
        lastSpawnAt = now;
        if (ripples.length >= MAX_RIPPLES) {
          ripples.shift();
        }
        ripples.push({
          x,
          y,
          born: now,
          strength: Math.min(1, 0.38 + dist / 65),
        });
      } else if (lastX === -9999) {
        lastX = x;
        lastY = y;
      }

      scheduleFrame();
    };

    const handlePointerLeave = () => {
      lastX = -9999;
      lastY = -9999;
    };

    container.addEventListener("pointermove", handlePointerMove, { passive: true });
    container.addEventListener("pointerleave", handlePointerLeave, { passive: true });

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      container.removeEventListener("pointermove", handlePointerMove);
      container.removeEventListener("pointerleave", handlePointerLeave);
      gl.deleteTexture(texture);
      gl.deleteBuffer(quad);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [containerRef, imageSrc]);

  return <canvas ref={canvasRef} className="treasol-hero-cursor-canvas" data-dw-skip="" aria-hidden="true" />;
}
