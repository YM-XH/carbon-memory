import { loadConceptLexicon } from '../core/policy.mjs';
import { readRetrievalAliases } from '../domain/retrieval-aliases.mjs';
import { tokenizeForFts } from './tokenizer.mjs';

export class ConceptBridge {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = opts;
    this.lexicon = loadConceptLexicon(root, opts);
    this.aliasesDoc = readRetrievalAliases(root, opts);
  }

  reload() {
    this.lexicon = loadConceptLexicon(this.root, this.opts);
    this.aliasesDoc = readRetrievalAliases(this.root, this.opts);
  }

  getEntryAliases(entryId) {
    return Array.isArray(this.aliasesDoc.entries?.[entryId]) ? this.aliasesDoc.entries[entryId] : [];
  }

  // Given an entry's text (title + tags + purpose + body + aliases), find matching concept lexicon entries
  // and emit their colloquial + domain tokens into `concept_tokens`
  deriveConceptTokensForDocument(docText) {
    const lower = String(docText ?? '').normalize('NFKC').toLowerCase();
    const matchedPhrases = [];
    for (const concept of this.lexicon.concepts ?? []) {
      const allTerms = [...(concept.terms ?? []), ...(concept.colloquial ?? [])];
      const hit = allTerms.some((term) => {
        const t = String(term).normalize('NFKC').toLowerCase();
        return t.length >= 2 && lower.includes(t);
      });
      if (hit) {
        matchedPhrases.push(...(concept.colloquial ?? []), ...(concept.terms ?? []));
      }
    }
    return tokenizeForFts(matchedPhrases.join(' '));
  }

  // Expand a colloquial or symptom-based user query into domain terms + matched concept IDs
  expandQuery(query) {
    const lower = String(query ?? '').normalize('NFKC').toLowerCase();
    const expandedTerms = new Set();
    const matchedConcepts = [];

    for (const concept of this.lexicon.concepts ?? []) {
      const hitsColloquial = (concept.colloquial ?? []).some((p) => lower.includes(String(p).normalize('NFKC').toLowerCase()));
      const hitsTerms = (concept.terms ?? []).some((p) => lower.includes(String(p).normalize('NFKC').toLowerCase()));
      if (hitsColloquial || hitsTerms) {
        matchedConcepts.push(concept.id);
        for (const t of concept.terms ?? []) expandedTerms.add(t);
        if (hitsTerms) {
          for (const c of concept.colloquial ?? []) expandedTerms.add(c);
        }
      }
    }

    // Also match sidecar aliases directly (returns entryIds that matched colloquial aliases)
    const directAliasEntryIds = new Set();
    for (const [entryId, phrases] of Object.entries(this.aliasesDoc.entries ?? {})) {
      for (const phrase of phrases ?? []) {
        const p = String(phrase).normalize('NFKC').toLowerCase();
        if (p.length >= 2 && (lower.includes(p) || p.includes(lower) && lower.length >= 3)) {
          directAliasEntryIds.add(entryId);
          expandedTerms.add(phrase);
        }
      }
    }

    return {
      expandedTerms: [...expandedTerms],
      matchedConcepts,
      directAliasEntryIds: [...directAliasEntryIds],
    };
  }
}
