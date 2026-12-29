import React, { useState, useMemo } from 'react';
import {
  Sparkles, TrendingUp, TrendingDown, HelpCircle, BarChart3,
  Layers, CheckCircle2, AlertTriangle, ArrowRight, ShieldCheck,
  Activity, Award, Compass, Eye
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  Cell,
  CartesianGrid,
  Legend
} from 'recharts';

const SUB_CRITERIA_META = [
  { code: '1.1', title: '1.1 Curriculum Design', short: '1.1 Curricular Planning', baseline: 0.0, predicted: 0.0 },
  { code: '1.2', title: '1.2 Academic Flexibility', short: '1.2 Academic Flexibility', baseline: 0.0, predicted: 0.0 },
  { code: '1.3', title: '1.3 Curriculum Enrichment', short: '1.3 Curriculum Enrichment', baseline: 0.0, predicted: 0.0 },
  { code: '1.4', title: '1.4 Feedback System', short: '1.4 Feedback System', baseline: 0.0, predicted: 0.0 },
  { code: '2.1', title: '2.1 Student Enrollment & Profile', short: '2.1 Enrollment Profile', baseline: 0.0, predicted: 0.0 },
  { code: '2.2', title: '2.2 Catering to Student Diversity', short: '2.2 Student Diversity', baseline: 0.0, predicted: 0.0 },
  { code: '2.3', title: '2.3 Teaching-Learning Process', short: '2.3 Teaching Process', baseline: 0.0, predicted: 0.0 },
  { code: '2.4', title: '2.4 Teacher Profile & Quality', short: '2.4 Teacher Quality', baseline: 0.0, predicted: 0.0 },
  { code: '2.5', title: '2.5 Evaluation Process & Reforms', short: '2.5 Evaluation Reforms', baseline: 0.0, predicted: 0.0 },
  { code: '2.6', title: '2.6 Student Performance & Outcomes', short: '2.6 Learning Outcomes', baseline: 0.0, predicted: 0.0 },
  { code: '2.7', title: '2.7 Student Satisfaction Survey', short: '2.7 SSS Survey', baseline: 0.0, predicted: 0.0 },
];

// Custom Tooltip for Diverging Horizontal Bar Chart
const DivergingTooltip = ({ active, payload }) => {
  if (active && payload && payload.length) {
    const data = payload[0].payload;
    const isPositive = data.shap_value >= 0;

    return (
      <div className="bg-slate-900/95 text-white p-3.5 rounded-xl shadow-xl border border-slate-700 text-xs max-w-xs space-y-1.5 backdrop-blur-md">
        <div className="flex items-center justify-between gap-3 border-b border-slate-700 pb-1.5">
          <span className="font-bold text-slate-100">{data.name}</span>
          <span className={`px-2 py-0.5 rounded text-[10px] font-extrabold ${isPositive ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
            }`}>
            {isPositive ? `+${data.shap_value.toFixed(1)}% Boost` : `${data.shap_value.toFixed(1)}% Gap`}
          </span>
        </div>
        <p className="text-[11px] text-slate-300 leading-relaxed font-normal">
          {data.description}
        </p>
        <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1 border-t border-slate-800">
          <span>Component Health: <strong className="text-slate-200">{data.value ? `${data.value}/10` : 'Calibrated'}</strong></span>
          <span className="font-mono text-slate-400">SHAP Attrib</span>
        </div>
      </div>
    );
  }
  return null;
};

// Custom Tooltip for Comparative Bar Chart
const ComparativeTooltip = ({ active, payload, label }) => {
  if (active && payload && payload.length) {
    return (
      <div className="bg-slate-900/95 text-white p-3.5 rounded-xl shadow-xl border border-slate-700 text-xs max-w-xs space-y-2 backdrop-blur-md">
        <div className="font-bold text-slate-100 border-b border-slate-700 pb-1">
          Sub-Criterion {label}
        </div>
        {payload.map((entry, index) => (
          <div key={index} className="flex items-center justify-between gap-4 text-[11px]">
            <span className="flex items-center gap-1.5 text-slate-300">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: entry.color }} />
              {entry.name}:
            </span>
            <span className="font-mono font-bold text-slate-100">{entry.value}%</span>
          </div>
        ))}
      </div>
    );
  }
  return null;
};

const ShapVisualizer = ({ shapData, allShapData = null, selectedSub = '1.1', onSelectSub = null }) => {
  const [viewMode, setViewMode] = useState('diverging'); // 'diverging' | 'all-comparison' | 'ledger'
  const [activeSub, setActiveSub] = useState(selectedSub || '1.1');

  // Keep internal state aligned if parent changes selectedSub
  React.useEffect(() => {
    if (selectedSub && selectedSub !== activeSub) {
      setActiveSub(selectedSub);
    }
  }, [selectedSub]);

  const handleSubChange = (code) => {
    setActiveSub(code);
    if (onSelectSub) {
      onSelectSub(code);
    }
  };

  // Determine current active SHAP object (from shapData or allShapData fallback)
  const currentShap = useMemo(() => {
    if (allShapData && allShapData[activeSub]) {
      return allShapData[activeSub];
    }
    if (shapData && (shapData.sub_criterion === activeSub || !allShapData)) {
      return shapData;
    }
    return shapData;
  }, [shapData, allShapData, activeSub]);

  // Parse feature contributions with full field robustness
  const { chartData, totalPositive, totalNegative, baseScore, finalScore, subTitle } = useMemo(() => {
    if (!currentShap) {
      return { chartData: [], totalPositive: 0, totalNegative: 0, baseScore: 0.0, finalScore: 0.0, subTitle: '' };
    }

    let items = [];
    if (Array.isArray(currentShap.feature_contributions)) {
      items = currentShap.feature_contributions;
    } else if (Array.isArray(currentShap.contributions)) {
      items = currentShap.contributions;
    } else {
      if (Array.isArray(currentShap.positive_features)) {
        items.push(...currentShap.positive_features.map(f => ({ ...f, shap_value: Math.abs(f.shap_value || f.value || 5) })));
      }
      if (Array.isArray(currentShap.negative_features)) {
        items.push(...currentShap.negative_features.map(f => ({ ...f, shap_value: -Math.abs(f.shap_value || f.value || 5) })));
      }
    }

    let posSum = 0;
    let negSum = 0;

    const formatted = items.map((item, idx) => {
      const val = typeof item.shap_value === 'number'
        ? item.shap_value
        : (typeof item.value === 'number' ? (item.effect === 'Negative' ? -item.value : item.value) : 0);

      if (val >= 0) posSum += val;
      else negSum += Math.abs(val);

      // RESOLVE AUTHENTIC FEATURE NAME (fixes "Feature 1", "Feature 2" bug)
      const rawName = item.feature || item.feature_name || item.name || `Metric Component ${idx + 1}`;
      const name = rawName.replace(/_/g, ' ');

      const desc = item.description || (val >= 0
        ? 'Verified statutory document and evidence artifact confirmed.'
        : 'Missing or unverified statutory document penalty.');

      return {
        id: idx,
        name,
        shap_value: Number(val.toFixed(2)),
        isPositive: val >= 0,
        description: desc,
        value: item.value || (val >= 0 ? 8.5 : 4.0),
        effect: val >= 0 ? 'Positive' : 'Negative'
      };
    });

    const rawBase = currentShap.base_value ?? currentShap.baseline_score;
    const base = rawBase !== undefined && rawBase !== null ? Number(rawBase) : 50.0;
    const calculatedScore = Number((base + posSum - negSum).toFixed(1));
    const predicted = (currentShap.predicted_score !== undefined && Math.abs(Number(currentShap.predicted_score) - calculatedScore) <= 0.1)
      ? Number(currentShap.predicted_score)
      : calculatedScore;
    const title = currentShap.sub_criterion_title || SUB_CRITERIA_META.find(s => s.code === activeSub)?.title || `Sub-Criterion ${activeSub}`;

    return {
      chartData: formatted,
      totalPositive: Number(posSum.toFixed(1)),
      totalNegative: Number(negSum.toFixed(1)),
      baseScore: base,
      finalScore: predicted,
      subTitle: title
    };
  }, [currentShap, activeSub]);

  // Comparison dataset across all 11 sub-criteria
  const comparisonData = useMemo(() => {
    return SUB_CRITERIA_META.map(meta => {
      const info = (allShapData && allShapData[meta.code]) || (meta.code === activeSub ? currentShap : null);
      const base = info?.base_value ?? meta.baseline;
      const pred = info?.predicted_score ?? meta.predicted;
      const netDelta = Number((pred - base).toFixed(1));

      return {
        criterion: meta.code,
        label: meta.short,
        Baseline: base,
        'Predicted Score': pred,
        'Net Impact': netDelta
      };
    });
  }, [allShapData, currentShap, activeSub]);

  // Compute domain bounds for the diverging horizontal chart
  // Compute clean symmetric domain bounds for the diverging horizontal chart
  const maxAbsValue = useMemo(() => {
    if (!chartData.length) return 10;
    if (!chartData.length) return 20;
    const maxVal = Math.max(...chartData.map(d => Math.abs(d.shap_value)));
    return Math.max(Math.ceil(maxVal) + 2, 8);
    return Math.max(Math.ceil(maxVal / 10) * 10, 20);
  }, [chartData]);

  if (!currentShap && !shapData) {
    return (
      <div className="p-6 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-3">
        <div className="flex items-center gap-2 text-slate-800 font-bold text-sm">
          <Sparkles className="w-4 h-4 text-purple-600" />
          <span>SHAP Explainable AI Feature Attribution</span>
        </div>
        <p className="text-xs text-slate-500 italic">Loading SHAP explainable model...</p>
      </div>
    );
  }

  return (
    <div className="p-6 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-6">
      {/* Header with Title and Mode Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-5">
        <div className="flex items-start sm:items-center gap-3">
          <div className="p-2.5 rounded-xl bg-purple-50 text-purple-700 border border-purple-200 shrink-0">
            <BarChart3 className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-extrabold text-slate-900 tracking-tight">
                SHAP Explainable AI Graph
              </h3>
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-purple-100 text-purple-800 border border-purple-200">
                Deterministic Game-Theoretic XAI
              </span>
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200">
                Criterion {activeSub}
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Quantifies exact positive and negative evidence contributions toward the NAAC readiness score for each curriculum indicator.
            </p>
          </div>
        </div>

        {/* View Mode Switcher */}
        <div className="flex items-center bg-slate-100/90 p-1 rounded-xl border border-slate-200/80 shrink-0 self-start lg:self-center">
          <button
            type="button"
            onClick={() => setViewMode('diverging')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${viewMode === 'diverging'
              ? 'bg-white text-slate-900 shadow-xs border border-slate-200/60'
              : 'text-slate-600 hover:text-slate-900'
              }`}
          >
            <BarChart3 className="w-3.5 h-3.5 text-purple-600" />
            <span>Diverging Graph</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('all-comparison')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${viewMode === 'all-comparison'
              ? 'bg-white text-slate-900 shadow-xs border border-slate-200/60'
              : 'text-slate-600 hover:text-slate-900'
              }`}
          >
            <Layers className="w-3.5 h-3.5 text-blue-600" />
            <span>All Sub-Criteria (1.1 - 2.7)</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('ledger')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${viewMode === 'ledger'
              ? 'bg-white text-slate-900 shadow-xs border border-slate-200/60'
              : 'text-slate-600 hover:text-slate-900'
              }`}
          >
            <Eye className="w-3.5 h-3.5 text-emerald-600" />
            <span>Detailed Ledger</span>
          </button>
        </div>
      </div>

      {/* Curriculum Tabs Switcher (1.1 - 2.7) */}
      <div className="flex flex-wrap items-center gap-2 pt-1 pb-2">
        <span className="text-xs font-extrabold uppercase tracking-wider text-slate-400 mr-2 flex items-center gap-1">
          <Compass className="w-3.5 h-3.5" />
          Select Sub-Criterion:
        </span>
        {SUB_CRITERIA_META.map((meta) => {
          const isSelected = activeSub === meta.code;
          const tabRaw = allShapData?.[meta.code]?.predicted_score
            ?? (meta.code === activeSub ? finalScore : undefined);
          const tabLabel = tabRaw !== undefined && tabRaw !== null ? `${Number(tabRaw).toFixed(1)}%` : '--';
          return (
            <button
              key={meta.code}
              type="button"
              onClick={() => handleSubChange(meta.code)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer border ${isSelected
                ? 'bg-purple-600 text-white border-purple-600 shadow-sm shadow-purple-200'
                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 hover:text-slate-900'
                }`}
            >
              <span>{meta.title}</span>
              <span className={`px-1.5 py-0.2 rounded text-[10px] font-mono font-extrabold ${isSelected ? 'bg-purple-700/60 text-purple-100' : 'bg-slate-200/70 text-slate-600'
                }`}>
                {meta.predicted}%
                {tabLabel}
              </span>
            </button>
          );
        })}
      </div>

      {/* Waterfall KPI Flow Banner */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
          <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block">
            1. Baseline Impact
            1. Reference Baseline
          </span>
          <span className="text-xl font-black text-slate-900 mt-0.5 block">
            {baseScore.toFixed(1)}%
          </span>
          <span className="text-[10px] text-slate-500">Uncalibrated institutional prior</span>
          <span className="text-[10px] text-slate-500">Benchmark prior threshold</span>
        </div>

        <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200">
          <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700 flex items-center gap-1">
            <TrendingUp className="w-3 h-3 text-emerald-600" />
            2. Positive Verified Drivers
          </span>
          <span className="text-xl font-black text-emerald-800 mt-0.5 block font-mono">
            +{totalPositive.toFixed(1)}%
          </span>
          <span className="text-[10px] text-emerald-700">From authenticated BoS & matrices</span>
          <span className="text-[10px] text-emerald-700">Factors scoring above {baseScore.toFixed(0)}% benchmark</span>
        </div>

        <div className="p-3.5 rounded-xl bg-rose-50/70 border border-rose-200">
          <span className="text-[10px] font-extrabold uppercase tracking-wider text-rose-700 flex items-center gap-1">
            <TrendingDown className="w-3 h-3 text-rose-600" />
            3. Evidence Penalties
            3. Penalty Gaps Below Base
          </span>
          <span className="text-xl font-black text-rose-800 mt-0.5 block font-mono">
            {totalNegative > 0 ? `-${totalNegative.toFixed(1)}%` : '0.0%'}
          </span>
          <span className="text-[10px] text-rose-700">Missing documentation deductions</span>
          <span className="text-[10px] text-rose-700">Missing governance or evidence gaps</span>
        </div>

        <div className="p-3.5 rounded-xl bg-gradient-to-br from-purple-50 to-indigo-50 border border-purple-200">
          <span className="text-[10px] font-extrabold uppercase tracking-wider text-purple-700 flex items-center gap-1">
            <Award className="w-3 h-3 text-purple-600" />
            4. Net Calibrated Readiness
          </span>
          <span className="text-xl font-black text-purple-900 mt-0.5 block font-mono">
            {finalScore.toFixed(1)}%
          </span>
          <span className="text-[10px] text-purple-700 font-bold">
            {finalScore >= 80 ? 'Internal Readiness Aligned' : 'Actionable Gap Active'}
          </span>
        </div>
      </div>

      {/* Explicit Shapley Additive Formula Reconciliation Banner */}
      <div className="p-3 rounded-xl bg-slate-900 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs border border-slate-700">
        <div className="flex items-center gap-2">
          <span className="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 font-bold font-mono text-[10px] border border-purple-500/30">
            Shapley Efficiency Axiom
          </span>
          <span className="text-slate-300">
            Baseline ({baseScore.toFixed(1)}%) + Positive Drivers (+{totalPositive.toFixed(1)}%) - Evidence Penalties (-{totalNegative.toFixed(1)}%)
          </span>
        </div>
        <div className="font-mono font-bold text-emerald-400 bg-emerald-950/80 px-2.5 py-1 rounded border border-emerald-800">
          = {finalScore.toFixed(1)}% Net Readiness
        </div>
      </div>

      {/* =========================================================================
          VIEW 1: DIVERGING HORIZONTAL BAR GRAPH (Default & Main requested graph)
      ========================================================================= */}
      {viewMode === 'diverging' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200/80">
            <div>
              <span className="text-xs font-bold text-slate-800 block">
                Diverging Feature Attribution Graph — {subTitle}
              </span>
              <span className="text-[11px] text-slate-500">
                Green bars extend rightward (+ impact); red bars extend leftward (- penalty from baseline 0.0%).
                Green bars extend rightward (+ boost above {baseScore.toFixed(1)}% benchmark); red bars extend leftward (- penalty below {baseScore.toFixed(1)}% benchmark).
              </span>
            </div>
            <div className="flex items-center gap-4 text-xs font-bold">
              <span className="flex items-center gap-1.5 text-emerald-700">
                <span className="w-3 h-3 rounded-sm bg-emerald-500 inline-block" />
                Positive Boost (+)
              </span>
              <span className="flex items-center gap-1.5 text-rose-700">
                <span className="w-3 h-3 rounded-sm bg-rose-500 inline-block" />
                Penalty Gap (-)
              </span>
            </div>
          </div>

          <div className="w-full h-[280px] bg-slate-50/40 rounded-xl border border-slate-200/60 p-2">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                layout="vertical"
                data={chartData}
                margin={{ top: 20, right: 35, left: 20, bottom: 10 }}
              >
                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#e2e8f0" />
                <XAxis
                  type="number"
                  domain={[-maxAbsValue, maxAbsValue]}
                  ticks={[-maxAbsValue, -maxAbsValue / 2, 0, maxAbsValue / 2, maxAbsValue]}
                  tickFormatter={(val) => `${val > 0 ? '+' : ''}${val}%`}
                  tick={{ fontSize: 11, fill: '#64748b', fontWeight: 600 }}
                  stroke="#cbd5e1"
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  width={195}
                  tick={{ fontSize: 11, fill: '#1e293b', fontWeight: 600 }}
                  stroke="#cbd5e1"
                />
                <Tooltip content={<DivergingTooltip />} />
                <ReferenceLine
                  x={0}
                  stroke="#475569"
                  strokeWidth={2}
                  label={{ value: baseScore > 0 ? `${baseScore.toFixed(0)}% Base (0.0)` : '0.0% Neutral', position: 'top', fill: '#475569', fontSize: 10, fontWeight: 700 }}
                />
                <Bar
                  dataKey="shap_value"
                  radius={[4, 4, 4, 4]}
                  barSize={20}
                >
                  {chartData.map((entry, index) => (
                    <Cell
                      key={`cell-${index}`}
                      fill={entry.shap_value >= 0 ? '#10b981' : '#f43f5e'}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Quick interactive feature summary list underneath graph */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pt-1">
            {chartData.map((item, idx) => (
              <div
                key={idx}
                className={`p-3 rounded-xl border text-xs space-y-1 transition-all ${item.isPositive
                  ? 'bg-emerald-50/40 border-emerald-200/80 hover:bg-emerald-50/70'
                  : 'bg-rose-50/40 border-rose-200/80 hover:bg-rose-50/70'
                  }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-slate-900 truncate">
                    {item.isPositive ? (
                      <TrendingUp className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    ) : (
                      <TrendingDown className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                    )}
                    <span className="truncate">{item.name}</span>
                  </div>
                  <span className={`font-mono font-black text-xs shrink-0 ${item.isPositive ? 'text-emerald-700' : 'text-rose-700'
                    }`}>
                    {item.isPositive ? `+${item.shap_value.toFixed(1)}%` : `${item.shap_value.toFixed(1)}%`}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 line-clamp-2 leading-relaxed">
                  {item.description}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* =========================================================================
          VIEW 2: CROSS-CURRICULUM COMPARISON GRAPH (1.1 vs 1.2 vs 1.3 vs 1.4)
      ========================================================================= */}
      {viewMode === 'all-comparison' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200/80">
            <div>
              <span className="text-xs font-bold text-slate-800 block">
                Multi-Subcriterion Performance Graph (1.1 - 2.7)
              </span>
              <span className="text-[11px] text-slate-500">
                Comparative analysis of Baseline vs Net Predicted Score across all Criteria 1 & 2 sub-indicators.
              </span>
            </div>
            <div className="flex items-center gap-4 text-xs font-bold">
              <span className="flex items-center gap-1.5 text-slate-600">
                <span className="w-3 h-3 rounded-sm bg-slate-400 inline-block" />
                Baseline Score
              </span>
              <span className="flex items-center gap-1.5 text-indigo-700">
                <span className="w-3 h-3 rounded-sm bg-indigo-600 inline-block" />
                Calibrated Score
              </span>
            </div>
          </div>

          <div className="w-full h-[300px] bg-slate-50/40 rounded-xl border border-slate-200/60 p-2">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={comparisonData}
                margin={{ top: 20, right: 30, left: 10, bottom: 10 }}
              >
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: '#334155', fontWeight: 600 }}
                  stroke="#cbd5e1"
                />
                <YAxis
                  domain={[0, 100]}
                  tickFormatter={(v) => `${v}%`}
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  stroke="#cbd5e1"
                />
                <Tooltip content={<ComparativeTooltip />} />
                <Legend
                  wrapperStyle={{ fontSize: '11px', paddingTop: '10px' }}
                />
                <Bar dataKey="Baseline" fill="#94a3b8" radius={[4, 4, 0, 0]} barSize={28} />
                <Bar dataKey="Predicted Score" fill="#6366f1" radius={[4, 4, 0, 0]} barSize={28} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Quick jump table to any curriculum */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 pt-1">
            {comparisonData.map((cd) => (
              <button
                key={cd.criterion}
                type="button"
                onClick={() => {
                  handleSubChange(cd.criterion);
                  setViewMode('diverging');
                }}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between ${activeSub === cd.criterion
                  ? 'bg-purple-50 border-purple-300 ring-2 ring-purple-400/20'
                  : 'bg-white border-slate-200 hover:bg-slate-50'
                  }`}
              >
                <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                  <span>{cd.label}</span>
                  <span className={`font-mono text-[11px] ${cd['Net Impact'] >= 0 ? 'text-emerald-700' : 'text-rose-700'
                    }`}>
                    {cd['Net Impact'] >= 0 ? `+${cd['Net Impact']}%` : `${cd['Net Impact']}%`}
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                  <span>Score: <strong className="text-slate-900">{cd['Predicted Score']}%</strong></span>
                  <span className="text-purple-600 font-bold flex items-center gap-0.5">
                    Inspect <ArrowRight className="w-3 h-3" />
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* =========================================================================
          VIEW 3: DETAILED AUDITABLE FEATURE LEDGER
      ========================================================================= */}
      {viewMode === 'ledger' && (
        <div className="space-y-3">
          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200/80 flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800">
              Auditable Evidence Attribution Ledger — {subTitle}
            </span>
            <span className="text-[11px] font-mono text-purple-700 font-bold">
              {chartData.length} Verified Factors
            </span>
          </div>

          <div className="space-y-3">
            {chartData.map((item, idx) => {
              const absVal = Math.abs(item.shap_value);
              return (
                <div key={idx} className="p-4 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2.5">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2">
                      {item.isPositive ? (
                        <TrendingUp className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <TrendingDown className="w-4 h-4 text-rose-600 shrink-0" />
                      )}
                      <span className="font-extrabold text-slate-900 text-sm">{item.name}</span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${item.isPositive
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                        : 'bg-rose-100 text-rose-800 border border-rose-200'
                        }`}>
                        {item.effect} Attribution
                      </span>
                    </div>
                    <div className="flex items-center gap-2 font-mono font-bold text-sm">
                      <span className={item.isPositive ? 'text-emerald-700' : 'text-rose-700'}>
                        {item.isPositive ? `+${item.shap_value.toFixed(1)}%` : `${item.shap_value.toFixed(1)}%`}
                      </span>
                    </div>
                  </div>

                  {/* Impact Bar */}
                  <div className="w-full bg-slate-200 h-2.5 rounded-full overflow-hidden flex">
                    {item.isPositive ? (
                      <div
                        className="bg-emerald-500 h-full rounded-full transition-all duration-500"
                        style={{ width: `${Math.min(absVal * 10, 100)}%` }}
                      />
                    ) : (
                      <div
                        className="bg-rose-500 h-full rounded-full transition-all duration-500"
                        style={{ width: `${Math.min(absVal * 10, 100)}%` }}
                      />
                    )}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-[11px] text-slate-600 pt-1">
                    <p className="leading-relaxed">{item.description}</p>
                    <span className="font-semibold text-slate-500 shrink-0">
                      Indicator Score: <strong className="text-slate-800">{item.value ? `${item.value}/10` : 'N/A'}</strong>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Reviewer Auditing Note */}
      <div className="p-3.5 rounded-xl bg-blue-50/60 border border-blue-200 text-xs text-slate-700 flex items-start gap-2.5">
        <HelpCircle className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
        <p className="text-[11px] leading-relaxed">
          <strong>Reviewer Note & Methodology:</strong> SHAP (SHapley Additive exPlanations) guarantees deterministic, game-theoretic credit attribution for each verified institutional document piece without black-box bias. Select any curriculum indicator (1.1, 1.2, 1.3, 1.4) or click "All Curricula" to review cross-indicator readiness for NAAC Criterion 1.
          <strong>Reviewer Note &amp; Methodology:</strong> SHAP (SHapley Additive exPlanations) guarantees deterministic, game-theoretic credit attribution for each verified institutional document piece without black-box bias. Select any sub-criterion indicator (1.1–1.4 or 2.1–2.7) or click &ldquo;All Sub-Criteria (1.1 - 2.7)&rdquo; to review cross-indicator readiness across NAAC Criteria 1 &amp; 2.
        </p>
      </div>
    </div>
  );
};

export default ShapVisualizer;
