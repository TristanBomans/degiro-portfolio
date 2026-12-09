  // Axis labels in the app's own face (--font-sans: DM Sans), a size under
  // the text around the chart.
  function chartFont() {
    const family = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() || 'sans-serif';
    return `${(window.matchMedia('(max-width: 860px)').matches ? 11 : 11.5) * textScale()}px ${family}`;
  }

  // Room for the axis labels, grown with the text size so they never clip.
  function chartPad() {
    const scale = textScale();
    const pad = window.matchMedia('(max-width: 860px)').matches
      ? { top: 8, right: 8, bottom: 22, left: 44 }
      : { top: 12, right: 12, bottom: 26, left: 52 };
    return { ...pad, bottom: Math.round(pad.bottom * scale), left: Math.round(pad.left * scale) };
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function chartColors() {
    const dark = document.documentElement.classList.contains('dark');
    return {
      value: cssVar('--primary') || '#4f46e5',
      invested: cssVar('--success') || '#10b981',
      open: cssVar('--warning') || '#f59e0b',
      grid: cssVar('--border') || (dark ? 'rgba(255,255,255,0.08)' : '#e4e4e7'),
      text: cssVar('--muted-foreground') || '#71717a',
      fill: dark ? 'rgba(99, 102, 241, 0.16)' : 'rgba(79, 70, 229, 0.10)',
      fillTop: dark ? 'rgba(99, 102, 241, 0.30)' : 'rgba(79, 70, 229, 0.18)',
      fillBottom: dark ? 'rgba(99, 102, 241, 0)' : 'rgba(79, 70, 229, 0)',
    };
  }

  // Monotone cubic (Fritsch–Carlson) through the points: smooth, but never
  // overshoots a local high or low. Dense series are already smooth enough.
  function smoothTangents(pts) {
    const n = pts.length;
    if (n < 3 || n > 400) return null;
    const slopes = [];
    for (let i = 0; i < n - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x || 1e-6;
      slopes.push((pts[i + 1].y - pts[i].y) / dx);
    }
    const tangents = [slopes[0]];
    for (let i = 1; i < n - 1; i++) {
      tangents.push(slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2);
    }
    tangents.push(slopes[n - 2]);
    for (let i = 0; i < n - 1; i++) {
      if (slopes[i] === 0) { tangents[i] = 0; tangents[i + 1] = 0; continue; }
      const a = tangents[i] / slopes[i];
      const b = tangents[i + 1] / slopes[i];
      const h = a * a + b * b;
      if (h > 9) {
        const t = 3 / Math.sqrt(h);
        tangents[i] = t * a * slopes[i];
        tangents[i + 1] = t * b * slopes[i];
      }
    }
    return tangents;
  }

  function traceSmoothLine(ctx, pts) {
    if (!pts.length) return;
    ctx.moveTo(pts[0].x, pts[0].y);
    const tangents = smoothTangents(pts);
    if (!tangents) {
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      return;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = (pts[i + 1].x - pts[i].x) / 3;
      ctx.bezierCurveTo(
        pts[i].x + dx, pts[i].y + tangents[i] * dx,
        pts[i + 1].x - dx, pts[i + 1].y - tangents[i + 1] * dx,
        pts[i + 1].x, pts[i + 1].y,
      );
    }
  }

  function tracePolyline(ctx, pts) {
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  }

  // Reads a drawn line at evenly spaced x positions: the same curve
  // traceSmoothLine draws, or the straight segments of a polyline.
  function sampleLine(pts, xs, linear = false) {
    const out = new Float64Array(xs.length).fill(NaN);
    if (!pts.length) return out;
    const tangents = linear ? null : smoothTangents(pts);
    const first = pts[0].x;
    const last = pts[pts.length - 1].x;
    let i = 0;
    for (let k = 0; k < xs.length; k++) {
      const x = xs[k];
      if (x < first - 1 || x > last + 1) continue;
      if (pts.length === 1) { out[k] = pts[0].y; continue; }
      while (i < pts.length - 2 && pts[i + 1].x < x) i++;
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const h = p1.x - p0.x || 1e-6;
      const s = Math.min(1, Math.max(0, (x - p0.x) / h));
      if (!tangents) {
        out[k] = p0.y + (p1.y - p0.y) * s;
        continue;
      }
      const s2 = s * s;
      const s3 = s2 * s;
      out[k] = (2 * s3 - 3 * s2 + 1) * p0.y + (s3 - 2 * s2 + s) * h * tangents[i]
        + (-2 * s3 + 3 * s2) * p1.y + (s3 - s2) * h * tangents[i + 1];
    }
    return out;
  }

  // A series that starts or ends inside the plot holds its edge value, so a
  // morph from it has somewhere to come from everywhere.
  function extendEdges(ys) {
    const out = Float64Array.from(ys);
    const firstIdx = out.findIndex((v) => !Number.isNaN(v));
    if (firstIdx < 0) return null;
    for (let k = 0; k < firstIdx; k++) out[k] = out[firstIdx];
    for (let k = firstIdx + 1; k < out.length; k++) if (Number.isNaN(out[k])) out[k] = out[k - 1];
    return out;
  }

  function samplesToPts(xs, ys) {
    const pts = [];
    for (let k = 0; k < xs.length; k++) if (!Number.isNaN(ys[k])) pts.push({ x: xs[k], y: ys[k] });
    return pts;
  }

  function fillArea(ctx, pts, baseY, top, colors, trace = traceSmoothLine) {
    if (!pts.length) return;
    ctx.beginPath();
    trace(ctx, pts);
    ctx.lineTo(pts[pts.length - 1].x, baseY);
    ctx.lineTo(pts[0].x, baseY);
    ctx.closePath();
    const gradient = ctx.createLinearGradient(0, top, 0, baseY);
    gradient.addColorStop(0, colors.fillTop);
    gradient.addColorStop(1, colors.fillBottom);
    ctx.fillStyle = gradient;
    ctx.fill();
  }

  // When what a chart shows changes, its lines morph from what was on screen
  // into the new shape while the axis eases to its new scale. A chart that
  // had nothing on screen fades in, its lines unfolding from their middle.
  const MORPH_MS = 560;
  const SAMPLE_STEP = 2;

  function startChartReveal(chart) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    chart.reveal = {
      start: performance.now(),
      fromRange: chart.shownRange || null,
      from: chart.shownSamples(),
    };
    nextChartFrame(chart);
  }

  // One pending frame per chart, however often it is asked to draw.
  function nextChartFrame(chart) {
    if (chart.frameRequest) return;
    chart.frameRequest = requestAnimationFrame(() => {
      chart.frameRequest = 0;
      chart.draw();
    });
  }

  function chartRevealState(chart, targetRange) {
    const reveal = chart.reveal;
    if (!reveal) return { progress: 1, range: targetRange, from: null, fresh: false };
    const t = Math.min(1, (performance.now() - reveal.start) / MORPH_MS);
    const eased = 1 - (1 - t) ** 3;
    if (t >= 1) chart.reveal = null;
    else nextChartFrame(chart);
    const from = reveal.fromRange;
    const range = from && reveal.from
      ? { min: from.min + (targetRange.min - from.min) * eased, max: from.max + (targetRange.max - from.max) * eased }
      : targetRange;
    return { progress: eased, range, from: reveal.from, fresh: !reveal.from };
  }

  // Every chart keeps what it last drew, so the next change can start there.
  // lines: { name: { pts, linear } } in canvas pixels.
  function chartFrame(chart, lines, left, plotW, morph) {
    const xs = [];
    for (let x = left; x < left + plotW; x += SAMPLE_STEP) xs.push(x);
    xs.push(left + plotW);
    const out = {};
    const mid = (ys) => {
      let lo = Infinity;
      let hi = -Infinity;
      ys.forEach((v) => { if (!Number.isNaN(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
      return (lo + hi) / 2;
    };
    const shown = {};
    for (const [name, line] of Object.entries(lines)) {
      out[name] = line.pts;
      shown[name] = line;
      if (morph.progress >= 1) continue;
      const target = sampleLine(line.pts, xs, line.linear);
      let from = morph.from && morph.from.xs.length === xs.length ? morph.from.lines[name] : null;
      if (!from && morph.fresh) {
        const m = mid(target);
        from = target.map((v) => m + (v - m) * 0.55);
      }
      if (!from) continue;
      const ys = target.map((v, k) => (Number.isNaN(v) ? NaN : from[k] + (v - from[k]) * morph.progress));
      out[name] = samplesToPts(xs, ys);
      shown[name] = { pts: out[name], linear: true };
    }
    // What is on screen now, for a morph that starts from here.
    chart.lastFrame = { xs, lines: shown };
    return out;
  }

  function shownSamplesOf(chart) {
    const frame = chart.lastFrame;
    if (!frame) return null;
    const lines = {};
    for (const [name, line] of Object.entries(frame.lines)) {
      const ys = extendEdges(sampleLine(line.pts, frame.xs, line.linear));
      if (ys) lines[name] = ys;
    }
    return Object.keys(lines).length ? { xs: frame.xs, lines } : null;
  }

  // The line's height at x, read from the drawn points.
  function yOnLine(pts, x) {
    if (!pts.length) return null;
    const ys = sampleLine(pts, [x], true);
    return Number.isNaN(ys[0]) ? null : ys[0];
  }

  const valuationChart = {
    canvas: null,
    ctx: null,
    wrap: null,
    tooltip: null,
    hoverIndex: null,
    scrubbing: false,
    reveal: null,
    shownRange: null,
    lastFrame: null,
    bound: false,

    placeLiveDot(point, opacity = 1) {
      const dot = $('chart-live-dot');
      if (!dot) return;
      dot.hidden = !point;
      if (!point) return;
      dot.style.transform = `translate(${point.x}px, ${point.y}px)`;
      dot.style.opacity = String(opacity);
    },

    pad: { top: 12, right: 12, bottom: 26, left: 52 },

    init() {
      this.canvas = $('valuation-canvas');
      this.wrap = $('chart-canvas-wrap');
      this.tooltip = $('chart-tooltip');
      if (!this.canvas || !this.wrap) return;
      this.ctx = this.canvas.getContext('2d');
      if (this.bound) return;
      this.bound = true;

      // Touch scrubs the selection (the header above shows the values), while a
      // mouse keeps the hover tooltip and selects on click or drag.
      const selectAt = (e) => {
        const idx = this.indexFromEvent(e);
        const date = idx != null ? this.visibleSlice()?.dates[idx] : null;
        if (date) selectGraphDate(date);
      };
      // A quick sideways flick pages the period (left for later, right for
      // earlier); a slower drag scrubs.
      let flick = null;
      this.canvas.addEventListener('pointerdown', (e) => {
        flick = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY, t: performance.now() };
        this.scrubbing = true;
        this.canvas.setPointerCapture?.(e.pointerId);
        if (e.pointerType !== 'mouse') this.tooltip.hidden = true;
        selectAt(e);
      });
      this.canvas.addEventListener('pointermove', (e) => {
        if (this.scrubbing) selectAt(e);
        if (e.pointerType === 'mouse') this.onPointer(e);
      });
      const endScrub = (e) => {
        if (!this.scrubbing) return;
        this.scrubbing = false;
        if (e.pointerType !== 'mouse') {
          this.hoverIndex = null;
          this.draw();
        }
        const start = flick;
        flick = null;
        if (start && e.type === 'pointerup') {
          const dx = e.clientX - start.x;
          const dy = e.clientY - start.y;
          const win = graphWindow();
          if (performance.now() - start.t < 320 && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5
            && win.shiftable && (dx < 0 ? win.canNext : win.canPrev)) {
            shiftGraphPeriod(dx < 0 ? 1 : -1);
            return;
          }
        }
        scheduleGraphSnapshot(true);
      };
      this.canvas.addEventListener('pointerup', endScrub);
      this.canvas.addEventListener('pointercancel', endScrub);
      this.canvas.addEventListener('pointerleave', (e) => {
        if (e.pointerType !== 'mouse') return;
        this.hoverIndex = null;
        this.tooltip.hidden = true;
        this.draw();
      });
      new ResizeObserver(() => this.draw()).observe(this.wrap);
    },

    visibleSlice() {
      const data = state.latestPortfolioHistoryData;
      if (!data?.dates?.length) return null;
      const { startIdx, endIdx } = graphWindow();
      return {
        dates: data.dates.slice(startIdx, endIdx + 1),
        values: data.values.slice(startIdx, endIdx + 1),
        invested: data.invested.slice(startIdx, endIdx + 1),
        openCost: (data.open_cost || []).slice(startIdx, endIdx + 1),
      };
    },

    yRange(slice) {
      const nums = [];
      for (let i = 0; i < slice.values.length; i++) {
        if (slice.values[i] != null) nums.push(slice.values[i]);
        if (slice.invested[i] != null) nums.push(slice.invested[i]);
        if (slice.openCost[i] != null) nums.push(slice.openCost[i]);
      }
      if (!nums.length) return { min: 0, max: 1 };
      const dataMin = Math.min(...nums);
      const dataMax = Math.max(...nums);
      if (state.chartAutoScale) {
        const span = dataMax - dataMin || Math.abs(dataMax) || 1;
        return { min: dataMin - span * 0.08, max: dataMax + span * 0.08 };
      }
      return { min: 0, max: dataMax > 0 ? dataMax * 1.08 : 1 };
    },

    layout() {
      const dpr = window.devicePixelRatio || 1;
      const width = this.wrap.clientWidth || 640;
      const height = this.wrap.clientHeight || 360;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.pad = chartPad();
      const { pad } = this;
      return {
        width, height,
        plotW: Math.max(1, width - pad.left - pad.right),
        plotH: Math.max(1, height - pad.top - pad.bottom),
      };
    },

    xOf(i, dates, plotW) {
      return xOfTime(dates[i], dates, this.pad.left, plotW);
    },

    yOf(v, range, plotH) {
      const t = (v - range.min) / (range.max - range.min || 1);
      return this.pad.top + plotH - t * plotH;
    },

    niceTicks(min, max, count = 4) {
      const span = max - min || 1;
      const raw = span / count;
      const mag = 10 ** Math.floor(Math.log10(raw));
      const norm = raw / mag;
      const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
      const start = Math.ceil(min / step) * step;
      const ticks = [];
      for (let v = start; v <= max + step * 0.01; v += step) ticks.push(v);
      return ticks;
    },

    indexFromEvent(e) {
      const slice = this.visibleSlice();
      if (!slice?.dates.length) return null;
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const { pad } = this;
      const plotW = Math.max(1, rect.width - pad.left - pad.right);
      return indexFromTimeX(x, slice.dates, pad.left, plotW);
    },

    onPointer(e) {
      const idx = this.indexFromEvent(e);
      if (idx == null) return;
      this.hoverIndex = idx;
      this.draw();
      this.showTooltip(idx, e);
    },

    showTooltip(idx, e) {
      const slice = this.visibleSlice();
      if (!slice) return;
      const date = slice.dates[idx];
      const value = slice.values[idx] ?? 0;
      const invested = slice.invested[idx] ?? 0;
      const openCost = slice.openCost[idx] ?? 0;
      const pretty = new Date(`${date}T00:00:00`).toLocaleDateString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric',
      });
      this.tooltip.innerHTML = `
        <div class="chart-tooltip-date">${pretty}</div>
        <div class="chart-tooltip-row">
          <i class="legend-swatch value"></i>
          <span>Portfolio value</span>
          <strong>${formatEur(value)}</strong>
        </div>
        <div class="chart-tooltip-row">
          <i class="legend-swatch invested"></i>
          <span>Net invested</span>
          <strong>${formatEur(invested)}</strong>
        </div>
        <div class="chart-tooltip-row">
          <i class="legend-swatch open"></i>
          <span>Open positions</span>
          <strong>${formatEur(openCost)}</strong>
        </div>
      `;
      this.tooltip.hidden = false;
      const wrapRect = this.wrap.getBoundingClientRect();
      const x = e.clientX - wrapRect.left;
      const y = e.clientY - wrapRect.top;
      const tipW = this.tooltip.offsetWidth;
      const tipH = this.tooltip.offsetHeight;
      const left = Math.min(wrapRect.width - tipW - 8, Math.max(8, x + 14));
      const top = Math.min(wrapRect.height - tipH - 8, Math.max(8, y - tipH - 12));
      this.tooltip.style.left = `${left}px`;
      this.tooltip.style.top = `${top}px`;
    },

    shownSamples() {
      return shownSamplesOf(this);
    },

    draw() {
      if (!this.ctx) this.init();
      if (!this.ctx) return;
      const slice = this.visibleSlice();
      const { width, height, plotW, plotH } = this.layout();
      const ctx = this.ctx;
      ctx.clearRect(0, 0, width, height);
      if (!slice?.dates.length) {
        this.lastFrame = null;
        this.placeLiveDot(null);
        return;
      }

      const targetRange = this.yRange(slice);
      const morph = chartRevealState(this, targetRange);
      const { progress, range } = morph;
      this.shownRange = range;
      const colors = chartColors();
      const n = slice.dates.length;
      const { pad } = this;

      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 1;
      ctx.fillStyle = colors.text;
      ctx.font = chartFont();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const yTicks = this.niceTicks(range.min, range.max);
      const yTickStep = yTicks.length > 1 ? yTicks[1] - yTicks[0] : (range.max - range.min) / 4;
      for (const tick of yTicks) {
        const y = this.yOf(tick, range, plotH);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
        ctx.fillText(formatAxisEur(tick, yTickStep), pad.left - 8, y);
      }

      ctx.save();
      if (progress < 1 && !morph.fresh) ctx.globalAlpha = 0.2 + 0.8 * progress;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const xTicks = axisTickDates(slice.dates);
      const seen = new Set();
      for (const date of xTicks) {
        const label = formatAxisDate(date, slice.dates);
        if (seen.has(label) && date !== xTicks[0] && date !== xTicks[xTicks.length - 1]) continue;
        seen.add(label);
        const isLast = date === xTicks[xTicks.length - 1] && xTicks.length > 1;
        ctx.textAlign = isLast ? 'right' : 'center';
        ctx.fillText(label, isLast ? pad.left + plotW : xOfTime(date, slice.dates, pad.left, plotW), pad.top + plotH + 8);
      }
      ctx.restore();

      const seriesPts = (series) => {
        const pts = [];
        for (let i = 0; i < n; i++) {
          if (series[i] == null) continue;
          pts.push({ x: this.xOf(i, slice.dates, plotW), y: this.yOf(series[i], range, plotH) });
        }
        return pts;
      };
      const valuePts = seriesPts(slice.values);
      const lines = chartFrame(this, {
        value: { pts: valuePts },
        invested: { pts: seriesPts(slice.invested), linear: true },
        open: { pts: seriesPts(slice.openCost), linear: true },
      }, pad.left, plotW, morph);
      const morphing = lines.value !== valuePts;
      const trace = morphing ? tracePolyline : traceSmoothLine;

      // A day window shows the days before it for context, dimmed.
      const win = graphWindow();
      const dimIdx = win.oneDay && win.baselineIdx > win.startIdx ? win.baselineIdx - win.startIdx : 0;
      const dimX = dimIdx ? valuePts[dimIdx]?.x : null;
      const contextPts = dimX != null ? lines.value.filter((p) => p.x <= dimX + 0.01) : [];
      const livePts = dimX != null ? lines.value.filter((p) => p.x >= dimX - 0.01) : lines.value;

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left - 4, pad.top - 4, plotW + 8, plotH + 8);
      ctx.clip();
      if (morph.fresh) ctx.globalAlpha = progress;
      fillArea(ctx, livePts, this.yOf(Math.max(0, range.min), range, plotH), pad.top, colors, trace);
      this.drawFlows(slice, plotW, plotH, colors, progress < 1 ? progress : 1);

      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = colors.invested;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      tracePolyline(ctx, lines.invested);
      ctx.stroke();

      ctx.setLineDash([1.5, 3.5]);
      ctx.strokeStyle = colors.open;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      tracePolyline(ctx, lines.open);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = colors.value;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (contextPts.length > 1) {
        const alpha = ctx.globalAlpha;
        ctx.globalAlpha = alpha * 0.32;
        ctx.beginPath();
        trace(ctx, contextPts);
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }
      ctx.beginPath();
      trace(ctx, livePts);
      ctx.stroke();
      ctx.restore();

      const lastPt = lines.value[lines.value.length - 1];
      this.placeLiveDot(state.chartRangeOffset === 0 ? lastPt : null, morph.fresh ? progress : 1);

      // Markers sit on the line as it is drawn, also while it morphs.
      const yOn = (name, series, i, x) => (morphing ? yOnLine(lines[name], x) : this.yOf(series[i], range, plotH));
      const dotAt = (x, y, color, r = 3.4) => {
        if (y == null) return;
        ctx.beginPath();
        ctx.fillStyle = color;
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = cssVar('--card') || '#fff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      };

      const markDate = state.selectedHistoryDate;
      if (markDate) {
        const mi = slice.dates.indexOf(markDate);
        if (mi >= 0) {
          const x = this.xOf(mi, slice.dates, plotW);
          ctx.setLineDash([3, 4]);
          ctx.strokeStyle = colors.value;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(x, pad.top);
          ctx.lineTo(x, pad.top + plotH);
          ctx.stroke();
          ctx.setLineDash([]);
          if (slice.values[mi] != null && this.hoverIndex !== mi) {
            dotAt(x, yOn('value', slice.values, mi, x), colors.value, 3.6);
          }
        }
      }

      if (this.hoverIndex != null && slice.dates[this.hoverIndex]) {
        const i = this.hoverIndex;
        const x = this.xOf(i, slice.dates, plotW);
        ctx.strokeStyle = colors.text;
        ctx.globalAlpha = 0.45;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        if (slice.values[i] != null) dotAt(x, yOn('value', slice.values, i, x), colors.value);
        if (slice.invested[i] != null) dotAt(x, yOn('invested', slice.invested, i, x), colors.invested);
        if (slice.openCost[i] != null) dotAt(x, yOn('open', slice.openCost, i, x), colors.open);
      }
    },

    // Money added or taken out shows as bars along the bottom of the plot,
    // in the colour of the invested line they move. Days too close to tell
    // apart share a bar.
    drawFlows(slice, plotW, plotH, colors, alpha) {
      const flows = windowFlows();
      if (!flows.length) return;
      const ctx = this.ctx;
      const { pad } = this;
      const buckets = new Map();
      for (const flow of flows) {
        const x = xOfTime(flow.date, slice.dates, pad.left, plotW);
        const key = Math.round(x / 5);
        const bucket = buckets.get(key) || { x, amount: 0 };
        bucket.amount += flow.amount;
        buckets.set(key, bucket);
      }
      const max = Math.max(...[...buckets.values()].map((b) => Math.abs(b.amount)));
      if (!(max > 0)) return;
      const base = pad.top + plotH;
      const tall = Math.min(22, plotH * 0.16);
      const selected = state.selectedHistoryDate;
      const selectedFlow = flows.find((f) => f.date === selected);
      ctx.save();
      for (const bucket of buckets.values()) {
        if (Math.abs(bucket.amount) < 0.5) continue;
        const h = Math.max(3, tall * Math.sqrt(Math.abs(bucket.amount) / max));
        const isSelected = selectedFlow && Math.abs(xOfTime(selectedFlow.date, slice.dates, pad.left, plotW) - bucket.x) < 3;
        ctx.globalAlpha = alpha * (isSelected ? 1 : 0.55);
        ctx.fillStyle = bucket.amount > 0 ? colors.invested : colors.text;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bucket.x - 1.5, base - h, 3, h, [1.5, 1.5, 0, 0]);
        else ctx.rect(bucket.x - 1.5, base - h, 3, h);
        ctx.fill();
      }
      ctx.restore();
    },
  };

  const lotChart = {
    canvas: null,
    ctx: null,
    wrap: null,
    tooltip: null,
    hoverIndex: null,
    reveal: null,
    shownRange: null,
    lastFrame: null,
    bound: false,
    pad: { top: 12, right: 12, bottom: 26, left: 52 },

    init() {
      this.canvas = $('lot-canvas');
      this.wrap = $('lot-chart-wrap');
      this.tooltip = $('lot-tooltip');
      if (!this.canvas || !this.wrap) return;
      this.ctx = this.canvas.getContext('2d');
      if (this.bound) return;
      this.bound = true;
      this.canvas.addEventListener('pointermove', (e) => this.onPointer(e));
      this.canvas.addEventListener('pointerleave', () => {
        this.hoverIndex = null;
        this.tooltip.hidden = true;
        this.draw();
      });
      new ResizeObserver(() => this.draw()).observe(this.wrap);
    },

    layout() {
      const dpr = window.devicePixelRatio || 1;
      const width = this.wrap.clientWidth || 480;
      const height = this.wrap.clientHeight || 280;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.pad = chartPad();
      const { pad } = this;
      return {
        width, height,
        plotW: Math.max(1, width - pad.left - pad.right),
        plotH: Math.max(1, height - pad.top - pad.bottom),
      };
    },

    xOf(i, dates, plotW) {
      return xOfTime(dates[i], dates, this.pad.left, plotW);
    },

    yOf(v, range, plotH) {
      const t = (v - range.min) / (range.max - range.min || 1);
      return this.pad.top + plotH - t * plotH;
    },

    niceTicks(min, max, count = 4) {
      const span = max - min || 1;
      const raw = span / count;
      const mag = 10 ** Math.floor(Math.log10(raw));
      const norm = raw / mag;
      const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
      const start = Math.ceil(min / step) * step;
      const ticks = [];
      for (let v = start; v <= max + step * 0.01; v += step) ticks.push(v);
      return ticks;
    },

    visibleSlice() {
      const data = state.lotChartData;
      if (!data?.dates?.length) return null;
      const [start, end] = getChartRangeBounds(state.selectedPerfRange, data.dates);
      let startIdx = data.dates.findIndex((d) => d >= start);
      let endIdx = data.dates.length - 1;
      for (let i = data.dates.length - 1; i >= 0; i--) {
        if (data.dates[i] <= end) { endIdx = i; break; }
      }
      if (startIdx === -1) startIdx = 0;
      if (endIdx < startIdx) endIdx = startIdx;
      return {
        dates: data.dates.slice(startIdx, endIdx + 1),
        values: data.values.slice(startIdx, endIdx + 1),
        costs: data.costs ? data.costs.slice(startIdx, endIdx + 1) : null,
        cost: data.cost ?? null,
        mode: data.mode || 'lot',
        buys: data.buys || null,
      };
    },

    yRange() {
      const slice = this.visibleSlice();
      if (!slice?.values?.length) return { min: 0, max: 1 };
      const nums = slice.values.filter((v) => v != null);
      if (slice.costs) nums.push(...slice.costs.filter((v) => v != null));
      if (slice.cost != null) nums.push(slice.cost);
      if (!nums.length) return { min: 0, max: 1 };
      const dataMin = Math.min(...nums);
      const dataMax = Math.max(...nums);
      const span = dataMax - dataMin || Math.abs(dataMax) || 1;
      return { min: dataMin - span * 0.08, max: dataMax + span * 0.08 };
    },

    indexFromEvent(e) {
      const slice = this.visibleSlice();
      if (!slice?.dates?.length) return null;
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const { pad } = this;
      const plotW = Math.max(1, rect.width - pad.left - pad.right);
      return indexFromTimeX(x, slice.dates, pad.left, plotW);
    },

    onPointer(e) {
      const idx = this.indexFromEvent(e);
      if (idx == null) return;
      this.hoverIndex = idx;
      this.draw();
      this.showTooltip(idx, e);
    },

    showTooltip(idx, e) {
      const slice = this.visibleSlice();
      if (!slice) return;
      const date = slice.dates[idx];
      const value = slice.values[idx] ?? 0;
      const cost = slice.costs ? slice.costs[idx] : slice.cost;
      const pretty = formatDay(date);
      const valueLabel = slice.mode === 'position' ? 'Position value' : 'Lot value';
      const gain = cost != null ? value - cost : null;
      const gainPct = cost > 0 && gain != null ? (gain / cost) * 100 : null;
      this.tooltip.innerHTML = `
        <div class="chart-tooltip-date">${pretty}</div>
        <div class="chart-tooltip-row">
          <i class="legend-swatch value"></i>
          <span>${valueLabel}</span>
          <strong>${formatEur(value)}</strong>
        </div>
        ${cost != null ? `<div class="chart-tooltip-row">
          <i class="legend-swatch invested"></i>
          <span>Cost</span>
          <strong>${formatEur(cost)}</strong>
        </div>` : ''}
        ${gain != null ? `<div class="chart-tooltip-row">
          <span>Gain / loss</span>
          <strong class="${numberClass(gain)}">${formatSignedEur(gain)}${gainPct != null ? ` (${formatPct(gainPct)})` : ''}</strong>
        </div>` : ''}
      `;
      this.tooltip.hidden = false;
      const wrapRect = this.wrap.getBoundingClientRect();
      const x = e.clientX - wrapRect.left;
      const y = e.clientY - wrapRect.top;
      const tipW = this.tooltip.offsetWidth;
      const tipH = this.tooltip.offsetHeight;
      this.tooltip.style.left = `${Math.min(wrapRect.width - tipW - 8, Math.max(8, x + 14))}px`;
      this.tooltip.style.top = `${Math.min(wrapRect.height - tipH - 8, Math.max(8, y - tipH - 12))}px`;
    },

    shownSamples() {
      return shownSamplesOf(this);
    },

    // A newly opened position starts from nothing, not from the last one.
    reset() {
      this.reveal = null;
      this.shownRange = null;
      this.lastFrame = null;
      this.hoverIndex = null;
    },

    draw() {
      if (!this.ctx) this.init();
      if (!this.ctx) return;
      const slice = this.visibleSlice();
      const { width, height, plotW, plotH } = this.layout();
      const ctx = this.ctx;
      ctx.clearRect(0, 0, width, height);
      if (!slice?.dates?.length) {
        this.lastFrame = null;
        return;
      }

      const targetRange = this.yRange();
      const morph = chartRevealState(this, targetRange);
      const { progress, range } = morph;
      this.shownRange = range;
      const colors = chartColors();
      const n = slice.dates.length;
      const { pad } = this;

      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 1;
      ctx.fillStyle = colors.text;
      ctx.font = chartFont();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const yTicks = this.niceTicks(range.min, range.max);
      const yTickStep = yTicks.length > 1 ? yTicks[1] - yTicks[0] : (range.max - range.min) / 4;
      for (const tick of yTicks) {
        const y = this.yOf(tick, range, plotH);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
        ctx.fillText(formatAxisEur(tick, yTickStep), pad.left - 8, y);
      }

      ctx.save();
      if (progress < 1 && !morph.fresh) ctx.globalAlpha = 0.2 + 0.8 * progress;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const xTicks = axisTickDates(slice.dates);
      const seen = new Set();
      for (const date of xTicks) {
        const label = formatAxisDate(date, slice.dates);
        if (seen.has(label) && date !== xTicks[0] && date !== xTicks[xTicks.length - 1]) continue;
        seen.add(label);
        const isLast = date === xTicks[xTicks.length - 1] && xTicks.length > 1;
        ctx.textAlign = isLast ? 'right' : 'center';
        ctx.fillText(label, isLast ? pad.left + plotW : xOfTime(date, slice.dates, pad.left, plotW), pad.top + plotH + 8);
      }
      ctx.restore();

      const seriesPts = (series) => {
        const pts = [];
        for (let i = 0; i < n; i++) {
          if (series[i] == null) continue;
          pts.push({ x: this.xOf(i, slice.dates, plotW), y: this.yOf(series[i], range, plotH) });
        }
        return pts;
      };
      const valuePts = seriesPts(slice.values);
      let costPts = [];
      if (slice.costs) costPts = seriesPts(slice.costs);
      else if (slice.cost != null) {
        const y = this.yOf(slice.cost, range, plotH);
        costPts = [{ x: pad.left, y }, { x: pad.left + plotW, y }];
      }
      const lines = chartFrame(this, {
        value: { pts: valuePts },
        cost: { pts: costPts, linear: true },
      }, pad.left, plotW, morph);
      const morphing = lines.value !== valuePts;
      const trace = morphing ? tracePolyline : traceSmoothLine;

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left - 4, pad.top - 4, plotW + 8, plotH + 8);
      ctx.clip();
      if (morph.fresh) ctx.globalAlpha = progress;

      if (lines.cost.length) {
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = colors.invested;
        ctx.lineWidth = slice.costs ? 1.6 : 1.5;
        ctx.beginPath();
        tracePolyline(ctx, lines.cost);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // The area represents the value series; always close it at the bottom of
      // the plot. A cost baseline can put fill above earlier value points.
      fillArea(ctx, lines.value, pad.top + plotH, pad.top, colors, trace);

      ctx.strokeStyle = colors.value;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      trace(ctx, lines.value);
      ctx.stroke();
      ctx.restore();

      const yOn = (name, series, i, x) => (morphing ? yOnLine(lines[name], x) : this.yOf(series[i], range, plotH));

      // Each purchase sits on the value line on the day it was bought.
      if (slice.buys?.length) {
        const first = slice.dates[0];
        const last = slice.dates[n - 1];
        const seenBuys = new Set();
        ctx.save();
        if (morph.fresh) ctx.globalAlpha = progress;
        for (const buy of slice.buys) {
          if (!buy.date || buy.date < first || buy.date > last) continue;
          const i = slice.dates.findIndex((d) => d >= buy.date);
          if (i < 0 || slice.values[i] == null || seenBuys.has(i)) continue;
          seenBuys.add(i);
          const x = this.xOf(i, slice.dates, plotW);
          const y = yOn('value', slice.values, i, x);
          if (y == null) continue;
          ctx.beginPath();
          ctx.arc(x, y, 3.6, 0, Math.PI * 2);
          ctx.fillStyle = cssVar('--card') || '#fff';
          ctx.fill();
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = colors.invested;
          ctx.stroke();
        }
        ctx.restore();
      }

      if (this.hoverIndex != null && slice.dates[this.hoverIndex]) {
        const i = this.hoverIndex;
        const x = this.xOf(i, slice.dates, plotW);
        ctx.strokeStyle = colors.text;
        ctx.globalAlpha = 0.45;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        const dot = (name, series, color) => {
          if (!series || series[i] == null) return;
          const y = yOn(name, series, i, x);
          if (y == null) return;
          ctx.beginPath();
          ctx.fillStyle = color;
          ctx.arc(x, y, 3.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = cssVar('--card') || '#fff';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        };
        dot('value', slice.values, colors.value);
        if (slice.costs) dot('cost', slice.costs, colors.invested);
      }
    },
  };
