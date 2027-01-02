export const CODEX_PLUGINS_DISABLED = true;

function isCommitSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
}

export function bundleIdentityEvidenceFailure(identity) {
  const reasons = Array.isArray(identity?.reasons) ? identity.reasons : [];
  if (identity?.status !== 'verified' || reasons.length > 0) {
    const status = JSON.stringify(identity?.status) ?? 'missing';
    return `status is ${status}${reasons.length ? ` (${JSON.stringify(reasons)})` : ''}. Expected verified status with no reasons.`;
  }
  if (identity.stamp?.dirty !== false) return 'Stamp is not clean.';
  if (identity.stamp.changedDuringBuild === true)
    return 'Checkout changed during the build.';
  if (identity.checkout?.dirty !== false) return 'Checkout is not clean.';
  if (
    !isCommitSha(identity.stamp.commit) ||
    !isCommitSha(identity.checkout.commit)
  )
    return 'Stamp and checkout commits must be 40-hex SHAs.';
  return null;
}

export function isValidCpuModel(value) {
  return (
    typeof value === 'string' &&
    value.length <= 200 &&
    /^[\x20-\x7e]+$/.test(value) &&
    value.trim() !== '' &&
    value !== 'unknown'
  );
}

export function baselineAdmissionFailures(
  baseline,
  manifest,
  { expectedRepeat } = {},
) {
  const failures = [];
  const benchmarkKind = manifest.releaseLike ? 'release-like' : 'e2e-relative';
  if (baseline?.benchmarkKind !== benchmarkKind)
    failures.push(
      `benchmarkKind must be ${benchmarkKind}. Found ${JSON.stringify(baseline?.benchmarkKind) ?? 'missing'}.`,
    );
  if (baseline?.profile !== manifest.profile)
    failures.push('baseline.json profile does not match the manifest.');

  if (manifest.releaseLike) {
    const identity = baseline?.source?.bundleIdentity;
    const evidenceFailure = bundleIdentityEvidenceFailure(identity);
    if (evidenceFailure) failures.push(`Bundle identity: ${evidenceFailure}`);
    else if (
      !isCommitSha(manifest.baselineSha) ||
      identity.stamp.commit !== manifest.baselineSha ||
      identity.checkout.commit !== manifest.baselineSha
    )
      failures.push(
        'Bundle identity: Stamp and checkout commits must match the manifest baselineSha.',
      );
  }
  if (baseline?.workRatchet?.passed === false)
    failures.push('workRatchet did not pass.');

  if (baseline?.environment?.codexPluginsDisabled !== CODEX_PLUGINS_DISABLED)
    failures.push(
      `baseline.json environment.codexPluginsDisabled must be ${CODEX_PLUGINS_DISABLED}. Record a new baseline with this driver.`,
    );

  const sampleCpu = baseline?.environment?.cpuModel;
  if (!isValidCpuModel(sampleCpu))
    failures.push('baseline.json has no valid CPU model.');
  if (
    !(manifest.schemaVersion === 1 && manifest.cpuModel === undefined) &&
    (!isValidCpuModel(manifest.cpuModel) || manifest.cpuModel !== sampleCpu)
  )
    failures.push(
      'The manifest CPU model must be valid and match baseline.json.',
    );

  const count = baseline?.repeat?.count;
  if (!Number.isInteger(count) || count < 2 || count > 100)
    return [...failures, 'baseline.json needs 2 to 100 repeated samples.'];
  if (
    expectedRepeat !== undefined &&
    (!Number.isInteger(expectedRepeat) || count !== expectedRepeat)
  )
    failures.push(
      `baseline.json repeat.count is ${count}. It must match the requested integer repeat count (${expectedRepeat}).`,
    );
  if (!Array.isArray(manifest.scenarios) || manifest.scenarios.length === 0)
    return [...failures, 'manifest.json has no requested scenarios.'];
  if (!Array.isArray(baseline?.scenarios))
    return [...failures, 'baseline.json has no scenario rows.'];

  const seen = new Map(manifest.scenarios.map((name) => [name, new Set()]));
  for (const row of baseline.scenarios) {
    const name = row?.name;
    const sample = row?.sample;
    const label = `${JSON.stringify(name) ?? 'missing scenario'} sample ${JSON.stringify(sample) ?? 'missing'}`;
    const samples = seen.get(name);
    if (
      !samples ||
      !Number.isInteger(sample) ||
      sample < 0 ||
      sample >= count
    ) {
      failures.push(`Unexpected row: ${label}.`);
      continue;
    }
    if (samples.has(sample)) failures.push(`Duplicate row: ${label}.`);
    samples.add(sample);
    if (row.status !== 'ok')
      failures.push(
        `${label}: status is ${JSON.stringify(row.status) ?? 'missing'}. Expected "ok".`,
      );
    if (row.responsiveness?.passed !== true)
      failures.push(
        `${label}: responsiveness.passed is ${JSON.stringify(row.responsiveness?.passed) ?? 'missing'}. Expected true.`,
      );
  }
  for (const [name, samples] of seen) {
    for (let sample = 0; sample < count; sample += 1) {
      if (!samples.has(sample))
        failures.push(`Missing row: ${JSON.stringify(name)} sample ${sample}.`);
    }
  }
  return failures;
}
