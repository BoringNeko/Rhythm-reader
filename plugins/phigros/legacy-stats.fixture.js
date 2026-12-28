function computeRhythmStats(r) {
  if (r && r.liveMode === 'phigros') {
    const score = Math.min(1000000, Math.max(0, Math.round(Number(r.liveScore) || 0)));
    const scoreRaw = String(score).padStart(7, '0');
    const scoreComma = scoreRaw.replace(/^(\d)(\d{3})(\d{3})$/, '$1,$2,$3');
    const status = r.playStatus || 'PLAYING';
    const isAP = status === 'AP';
    const isFC = status === 'FC';
    const isResult = r.phase === 'result';
    const partial = !isResult || r.judgesSource === 'score_delta' || r.judgesSource === 'live_estimate';
    const counts = [r.perfect, r.good, r.bad, r.miss].map(value =>
      r.hasJudges && Number.isInteger(value) && value >= 0 ? value : null);
    const judges = counts.map((value, index) => {
      if (value === null) return '—';
      if (r.judgesSource === 'live_estimate' || (partial && index >= 2)) return '≈' + value;
      return String(value);
    });
    const [perfect, good, bad, miss] = counts;
    const judged = counts.reduce((sum, count) => sum + (count ?? 0), 0);
    const canCalculate = r.phase === 'playing'
      ? perfect !== null && good !== null
      : !partial && !counts.includes(null);
    let accText = isResult ? '待确认' : '—';
    if (isResult && Number.isFinite(r.liveAcc)) {
      accText = `${r.liveAcc.toFixed(2)}%`;
    } else if (canCalculate && judged > 0) {
      const estimated = r.judgesSource === 'live_estimate' || bad === null || miss === null;
      const accuracy = (perfect * 100 + good * 65) / judged;
      accText = `${estimated ? '≈' : ''}${accuracy.toFixed(2)}%`;
    }

    const progRatio = Math.min(1, Math.max(0.01, Number(r.liveProgress) || 0.01));
    return {
      accText,
      scoreNum: score,
      scoreRaw,
      scoreComma,
      lineColor: isAP ? '#fde047' : (isFC ? '#38bdf8' : '#e2e8f0'),
      badgeBg: isAP ? 'var(--md-primary)' : (isFC ? 'var(--md-tertiary)' : 'var(--md-surface-container-high)'),
      badgeTextColor: isAP ? 'var(--md-on-primary)' : (isFC ? 'var(--md-on-tertiary)' : 'var(--md-judge-m)'),
      badgeText: isAP ? '★ ALL PERFECT' : (isFC ? '✦ FULL COMBO' : (isResult ? '● CLEAR' : '● PLAYING')),
      shortLabel: isAP ? 'ALL PERFECT' : (isFC ? 'FULL COMBO' : 'PLAYING'),
      progRatio,
      progPct: Math.min(100, Math.round(progRatio * 100)),
      judges,
      judgesPending: judges.every(value => value === '—')
    };
  }

  const totalNotes = Math.max(1, Number(r.totalNotes) || 1000);
  const perfect = Number(r.perfect) || 0;
  const good = Number(r.good) || 0;
  const bad = Number(r.bad) || 0;
  const miss = Number(r.miss) || 0;
  const combo = Number(r.combo) || 0;

  const hitTotal = Math.max(1, perfect + good + bad + miss);
  const acc = ((perfect + good * 0.65 + bad * 0.2) / hitTotal) * 100;
  const score = Math.min(
    1000000,
    Math.round(((perfect + good * 0.65) / totalNotes) * 900000 + (combo / totalNotes) * 100000)
  );
  const scoreRaw = String(score).padStart(7, '0');
  const scoreComma = scoreRaw.replace(/^(\d)(\d{3})(\d{3})$/, '$1,$2,$3');
  const isAP = good === 0 && bad === 0 && miss === 0;
  const isFC = !isAP && bad === 0 && miss === 0;

  return {
    accText: `${acc.toFixed(2)}%`,
    scoreNum: score,
    scoreRaw,
    scoreComma,
    lineColor: isAP ? '#fde047' : (isFC ? '#38bdf8' : '#e2e8f0'),
    badgeBg: isAP ? 'var(--md-primary)' : (isFC ? 'var(--md-tertiary)' : 'var(--md-surface-container-high)'),
    badgeTextColor: isAP ? 'var(--md-on-primary)' : (isFC ? 'var(--md-on-tertiary)' : 'var(--md-judge-m)'),
    badgeText: isAP ? '★ ALL PERFECT' : (isFC ? '✦ FULL COMBO' : '● PLAYING'),
    shortLabel: isAP ? 'ALL PERFECT' : (isFC ? 'FULL COMBO' : 'PLAYING'),
    progRatio: Math.min(0.98, Math.max(0.03, (perfect + good + bad + miss) / totalNotes)),
    progPct: Math.min(100, Math.round(((perfect + good + bad + miss) / totalNotes) * 100)),
    judges: [perfect, good, bad, miss].map(String),
    judgesPending: false
  };
}
module.exports = { computeRhythmStats };
