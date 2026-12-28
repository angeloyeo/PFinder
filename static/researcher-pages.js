function orderResearcherPages(members,pageSize,accountMembers,groupNeighbors) {
  const paged = members.length > pageSize;
  const ranked = members.map(member => ({member,seed:Number(accountMembers.has(member.id)),
    degree:groupNeighbors.get(member.id).size}));
  ranked.sort((a,b) => (paged ? b.degree-a.degree : 0) || b.seed-a.seed ||
    b.member.paperCount-a.member.paperCount || a.member.name.localeCompare(b.member.name) ||
    a.member.id.localeCompare(b.member.id));
  if (!paged) return ranked.map(row => row.member);
  const connected = [], solo = [];
  for (const row of ranked) (row.degree ? connected : solo).push(row.member);
  const pending = new Set(connected.map(member => member.id));
  const rank = new Map(connected.map((member,index) => [member.id,index]));
  const ordered = [];
  let seedIndex = 0;
  let soloIndex = 0;
  for (let start = 0; start < members.length; start += pageSize) {
    const end = Math.min(start+pageSize,members.length);
    const soloEnd = Math.round(end*solo.length/members.length);
    const connectedSlots = end-start-(soloEnd-soloIndex);
    // The smallest original rank is the next coauthor on this page.
    const frontier = [];
    const queued = new Set();
    for (let slot = 0; slot < connectedSlots; slot++) {
      while (seedIndex < connected.length && !pending.has(connected[seedIndex].id)) seedIndex++;
      // Start each page with a highly connected researcher, then keep their coauthors nearby.
      let next = connected[seedIndex];
      if (frontier.length) {
        next = connected[frontier[0]];
        const last = frontier.pop();
        if (frontier.length) {
          let parent = 0;
          for (let child = 1; child < frontier.length; child = 2*parent+1) {
            if (child+1 < frontier.length && frontier[child+1] < frontier[child]) child++;
            if (frontier[child] >= last) break;
            frontier[parent] = frontier[child];
            parent = child;
          }
          frontier[parent] = last;
        }
      }
      ordered.push(next);
      pending.delete(next.id);
      for (const id of groupNeighbors.get(next.id)) {
        if (!pending.has(id) || queued.has(id)) continue;
        queued.add(id);
        const priority = rank.get(id);
        let index = frontier.length;
        while (index > 0) {
          const parent = Math.floor((index-1)/2);
          if (frontier[parent] <= priority) break;
          frontier[index] = frontier[parent];
          index = parent;
        }
        frontier[index] = priority;
      }
    }
    ordered.push(...solo.slice(soloIndex,soloEnd));
    soloIndex = soloEnd;
  }
  return ordered;
}

if (typeof module !== 'undefined') module.exports = orderResearcherPages;
