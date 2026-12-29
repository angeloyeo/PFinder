// Older imports stored these generated labels in Korean. Translate them at
// the display boundary so archived decisions and source documents stay intact.
const labels = new Map([
  ['보충자료', 'Supplementary material'],
  ['공개 캡슐', 'Public capsule'],
  ['DOI 페이지', 'DOI landing page'],
  ['자동 검증 출처', 'Automated verification source'],
  ['PubMed Central 원문', 'PubMed Central full text'],
  ['공개 원문', 'Open full text'],
  ['원문 PDF', 'Full-text PDF'],
  ['출판사 페이지', 'Publisher page'],
]);

const phrases = new Map([
  ['자동 검증 결과가 사용 미확인으로 기록되어 있습니다.', 'Automated verification left product use unconfirmed.'],
  ['자동 검증 중 오류가 기록되었습니다.', 'The verifier reported an error.'],
  ['자동 검증이 보류 사유를 기록했습니다.', 'The verifier recorded a reason for holding this paper.'],
  ['검증 기록에 제품명이 포함된 문장이 남아 있습니다. 사용 맥락을 확인하세요.', 'A saved passage mentions the product. Check the surrounding text for how it was used.'],
  ['공개 캡슐 링크가 있습니다. 실행 환경이나 코드에 제품명이 있는지 확인하세요.', 'Check the code and runtime environment in the linked public capsule for the product.'],
  ['저장된 보충자료 링크에서 제품 사용 여부를 확인할 수 있습니다.', 'Check the linked supplementary material for evidence of product use.'],
  ['OpenAlex 초록에 제품명이 있습니다.', 'The OpenAlex abstract mentions the product.'],
  ['논문 제목에 제품명이 있습니다.', 'The paper title mentions the product.'],
  ['월별 체크포인트에 처리 예약 시각이 남아 있습니다.', 'The monthly checkpoint records when the DOI was scheduled for processing.'],
  ['자동 검증이 확보한 문장에 제품명이 있습니다.', 'A saved verification passage mentions the product.'],
  ['논문 제목 또는 OpenAlex 초록에 제품명이 있습니다.', 'The paper title or OpenAlex abstract mentions the product.'],
  ['Code Ocean 공개 캡슐 DOI가 있습니다.', 'The DOI links to a public Code Ocean capsule.'],
  ['저장된 보충자료 링크가 있습니다.', 'A link to supplementary material is available.'],
  ['공개 캡슐에서 실행 환경과 코드 파일을 확인할 수 있습니다.', 'Check the code and runtime environment in the public capsule.'],
]);

const actions = new Map([
  ['보충자료나 공개 캡슐에서 사용 근거를 확인하세요.', 'Check the supplement or public capsule for evidence of use.'],
  ['연결된 원문에서 제품이 어떤 목적으로 언급됐는지 확인하세요.', 'Open the linked full text to check how the authors mention the product.'],
  ['기록된 제품명 단서를 따라 원문에서 사용 맥락을 확인하세요.', 'Look for the recorded product name in the full text and read the surrounding passage.'],
  ['저장된 원문 링크에서 사용 근거를 확인하세요.', 'Check the linked full text for evidence of use.'],
  ['DOI 페이지에서 확인 가능한 자료를 찾아보세요.', 'Look for the paper or supporting material on the DOI landing page.'],
]);

function englishHint(hint) {
  if (phrases.has(hint)) return phrases.get(hint);
  const parsed = /^자동 검증이 본문 자료 (\d+)건을 읽었지만 제품 사용을 확인하지 못했습니다\.$/.exec(hint);
  if (parsed) return `The verifier checked ${parsed[1]} full-text ${parsed[1] === '1' ? 'source' : 'sources'}. Product use remains unconfirmed.`;
  const blocked = /^원문 요청 (\d+)건이 차단되었거나 실패했습니다\.$/.exec(hint);
  if (blocked) return `${blocked[1]} full-text ${blocked[1] === '1' ? 'request was' : 'requests were'} blocked or failed.`;
  const attempt = /^(\d{4}-\d{2}-\d{2}) 자동 검증 시도 후 미결입니다\. (.+)$/.exec(hint);
  if (attempt && actions.has(attempt[2])) return `Still pending after the automated check on ${attempt[1]}. ${actions.get(attempt[2])}`;
  const timestamp = /^자동 검증을 시도한 뒤에도 대기 중입니다\. 시도 기록 · (\d{4}-\d{2}-\d{2}(?:T[\d:.+Z-]+)?)$/.exec(hint);
  if (timestamp) return `Still pending after the automated check on ${timestamp[1]}.`;
  const softcite = 'Softcite 제품명 색인 · ';
  return hint.startsWith(softcite) ? 'Softcite product index · ' + hint.slice(softcite.length) : hint;
}

export function candidateDisplay(links, hints, holdReason) {
  // A hold reason can also be verbatim report text. Recognize generated
  // reasons only with the matching verifier hint from the Korean importer.
  const error = '자동 검증 오류 · ';
  if (hints.includes('자동 검증 중 오류가 기록되었습니다.') && holdReason.startsWith(error)) {
    holdReason = 'Verification error · ' + holdReason.slice(error.length);
  } else if (hints.includes('자동 검증 결과가 사용 미확인으로 기록되어 있습니다.') && hints.includes(holdReason)) {
    if (/^원문 요청 \d+건이 차단되었거나 실패했습니다\.$/.test(holdReason)) holdReason = englishHint(holdReason);
  }
  return {
    links: links.map(link => ({...link, label: labels.get(link.label) ?? link.label})),
    hints: hints.map(englishHint),
    holdReason,
  };
}
