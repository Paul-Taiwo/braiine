# RAG Document Ingestion: State of the Art (Early 2026)

## Research Report for one_brain Multi-Tenant Memory Layer

**Date:** 2026-04-01
**System context:** PostgreSQL + pgvector, hybrid search (BM25 + vector + graph), text-embedding-3-small (1536 dim), Node.js/TypeScript backend, multi-tenant architecture serving AI coding agents.

---

## Executive Summary

### Key Findings

1. **Document extraction:** Docling (IBM) via its REST API (docling-serve) is the best overall choice for structured PDF/DOCX extraction in a Node.js backend. It achieves 97.9% table extraction accuracy, preserves semantic hierarchy, and handles 20+ formats. For native-text PDFs where speed matters, PyMuPDF4LLM (0.12s per doc) or unpdf (pure JS) provide fast fallback paths. Marker is the strongest alternative for mixed-content documents with code blocks and math.

2. **Chunking:** Start with recursive character splitting at 512 tokens with 10-20% overlap (50-100 tokens). Then invest in Anthropic's contextual retrieval -- prepending a 50-100 token context summary per chunk before embedding. This combination reduces retrieval failure rate by 49% (to 2.9%), and by 67% when paired with a reranker. The preprocessing cost is approximately $1.02 per million document tokens, reducible by 90% with prompt caching.

3. **Embedding strategy:** Contextual embeddings (Anthropic's approach) remain the highest-ROI embedding improvement. Prepend a document-level summary + chunk position context to each chunk before embedding with text-embedding-3-small. HyDE adds latency (25-60%) and hallucination risk -- use it only as a query-time fallback for ambiguous queries, not as an indexing strategy.

4. **Hybrid retrieval:** Your existing BM25 + vector approach is correct. The clear next step is adding a reranker stage. Cohere Rerank 4 Pro (+33-40% accuracy, +100-400ms latency) or the open-source bge-reranker-v2-m3 for self-hosted. The pattern is: retrieve broadly (top-20), rerank precisely (top-5), send only the best to the LLM.

5. **Multimodal:** For PDFs with diagrams, use a dual-path approach: (a) extract text normally for text content, (b) use a vision LLM (Claude, GPT-4o) to describe diagrams/charts, embed those descriptions alongside text chunks. voyage-multimodal-3 or Cohere Embed v4 for unified multimodal embedding when budget allows. ColPali is the frontier research option for treating entire PDF pages as images.

---

## 1. Document-to-Text Extraction

### 1.1 Comparative Analysis

| Tool | Structure Preservation | Tables | Code Blocks | OCR | Speed | Format Support | Node.js Integration |
|------|----------------------|--------|-------------|-----|-------|----------------|-------------------|
| **Docling (IBM)** | Excellent (semantic hierarchy) | 97.9% accuracy (TableFormer) | Good | Yes (Granite-Docling-258M) | Moderate | PDF, DOCX, PPTX, HTML, images | REST API (docling-serve) |
| **Marker (VikParuchuri)** | Excellent (structure fidelity) | Good (FinTabNet benchmarked) | Excellent (native support) | Yes (Surya OCR) | Fast on GPU | PDF, DOCX, PPTX, XLSX, HTML, EPUB | REST API (marker-api) |
| **MinerU (OpenDataLab)** | Excellent | Good | Good | Yes (PaddleOCR) | Moderate | PDF, DOCX, images | REST API (MinerU API) |
| **PyMuPDF4LLM** | Good (markdown output) | Moderate | Limited | Basic | Very fast (0.12s) | PDF only | Python sidecar / REST |
| **LlamaParse** | Good | Good | Moderate | Yes | Cloud-dependent | PDF, DOCX, PPTX | REST API (cloud) |
| **Unstructured.io** | Good (semantic chunks) | Good | Moderate | Yes | 1.29s per doc | 64+ formats | REST API (cloud or self-hosted) |
| **Apache Tika** | Basic (plain text) | Poor | None | Tesseract | Fast | 1000+ formats | node-tika bridge (Java dep) |
| **pdf-parse / unpdf** | Basic (plain text) | None | None | None | Very fast | PDF only | Native npm |
| **pdfjs-dist** | Basic (per-glyph positioning) | None | None | None | Fast | PDF only | Native npm |

### 1.2 Evidence-Based Rankings

**Tier 1 -- Best overall accuracy:**
- **Docling**: 97.9% complex table extraction accuracy in the Procycons 2025 benchmark [Procycons, 2025]. 37,000+ GitHub stars, 100+ releases since August 2025. Purpose-built for RAG pipelines with structured DoclingDocument output.
- **Marker**: Claims to beat LlamaParse, Mathpix, and Docling on accuracy+speed [Paruchuri, 2025]. Benchmarked on H100. Optional `--use_llm` flag layers an LLM for accuracy-critical documents. Best for documents with code blocks, math, and forms.

**Tier 2 -- Strong alternatives:**
- **MinerU**: Score of 86.2 on OmniDocBench (v1.5) [OpenDataLab, 2025]. Best for CJK content and complex layouts. Active development from Shanghai AI Lab.
- **LlamaParse**: Best quality/cost ratio for cloud-based extraction. $300/month at 100K documents vs $1,000 for Gemini 3 Pro [Applied AI, 2025].

**Tier 3 -- Speed-optimized:**
- **PyMuPDF4LLM**: 0.12s per document with good markdown output. Best for native-text PDFs where speed matters. CPU-only, no GPU required.
- **unpdf**: Pure TypeScript, modern alternative to pdf-parse. Uses pdfjs-dist internally. Good for simple text extraction.

**Not recommended for RAG:**
- **Apache Tika**: Broad format support but poor structure preservation. Java dependency adds operational complexity.
- **pdf-parse**: Unmaintained (replaced by unpdf). No structure preservation.

### 1.3 Recommendation for one_brain

**Primary path:** Deploy Docling via `docling-serve` as a Docker sidecar. Call its REST API (`POST /v1/convert/source`) from Node.js. This handles PDF, DOCX, PPTX, and images in one service with the best structure preservation.

**Fast fallback:** For simple native-text PDFs where speed matters, use `unpdf` (npm package) directly in Node.js. It handles basic extraction at native JS speed with no external dependency.

**DOCX-specific:** For DOCX files, `mammoth.js` (npm) converts to clean HTML preserving headings, tables, and lists. Chain with `turndown` to get Markdown. This runs entirely in Node.js with no external service.

```
Pipeline: Document -> Docling REST API -> Markdown/JSON -> Chunker -> Embedder
Fallback: Simple PDF -> unpdf (native JS) -> plain text -> Chunker -> Embedder
DOCX:     DOCX -> mammoth.js -> HTML -> turndown -> Markdown -> Chunker -> Embedder
```

### 1.4 Source Credibility Assessment

- Procycons benchmark: Independent, tests on real sustainability reports. Methodology documented. **High credibility.**
- Paruchuri (Marker author) claims: Self-reported benchmarks. Potential bias. **Moderate credibility** -- verify independently.
- Applied AI (800+ document study): Large-scale, multi-parser comparison. **High credibility.**
- OmniDocBench: Academic benchmark (arxiv:2412.07626). **High credibility.**

---

## 2. Chunking Strategy

### 2.1 Comparative Analysis

| Strategy | Benchmark Accuracy | Complexity | Compute Cost | Best For |
|----------|-------------------|------------|-------------|----------|
| **Recursive character splitting (512 tokens)** | 69% end-to-end (Vecta Feb 2026) | Low | Low | General purpose starting point |
| **Fixed-size (400-512 words)** | Competitive with semantic | Low | Low | Homogeneous documents |
| **Semantic chunking (by heading/section)** | 74-80% (varies heavily by doc) | Medium | Low | Multi-topic documents |
| **Contextual chunking (Anthropic)** | 49% failure reduction vs baseline | Medium | $1.02/M tokens | Any document type |
| **Late chunking (Jina)** | Efficient but lower relevance | Low | Low | Speed-critical, high-volume |
| **Recursive abstract (RAPTOR)** | +20% on QuALITY benchmark | High | High (multiple LLM calls) | Long documents, multi-hop Q&A |

### 2.2 Key Research Findings

**Fixed vs. Semantic chunking:** A Vectara NAACL 2025 peer-reviewed study found that fixed-size chunking consistently outperformed semantic chunking across document retrieval, evidence retrieval, and answer generation [Vectara, NAACL 2025]. This contradicts intuition but is explained by the fact that semantic chunking often produces fragments averaging only 43 tokens, which score just 54% accuracy.

**Recursive splitting wins at 512 tokens:** A February 2026 benchmark by Vecta across 50 academic papers placed recursive 512-token splitting first at 69% end-to-end accuracy [Vecta, 2026].

**Contextual retrieval (Anthropic):** Prepending 50-100 tokens of context per chunk before embedding reduces top-20 retrieval failure from 5.7% to 2.9% (49% reduction). Combined with a reranker, failure drops by 67% [Anthropic, 2024]. The processing cost is $1.02 per million document tokens at base rate, reducible by ~90% with prompt caching.

**Late chunking (Jina):** Inverts the pipeline to "embed then chunk." Recent research (arxiv:2504.19754, April 2025) found that contextual retrieval preserves semantic coherence more effectively than late chunking, though late chunking offers higher processing efficiency [arxiv, 2025].

**RAPTOR:** Provides 20% absolute accuracy improvement on QuALITY benchmark by building a tree of recursive summaries [RAPTOR, ICLR 2024]. Best for multi-hop reasoning over long documents, but compute-intensive.

### 2.3 Optimal Parameters for text-embedding-3-small

Based on converging evidence from multiple sources:

- **Chunk size:** 512 tokens (approximately 2,000 characters or ~400 words)
- **Overlap:** 10-20% (50-100 tokens)
- **Splitter:** Recursive character splitter respecting paragraph and heading boundaries
- **Context prefix:** 50-100 tokens of document context prepended per chunk (contextual retrieval)

**Important:** Your current 400-word chunks are very close to optimal (approximately 512 tokens). The main improvement is not in changing chunk size but in adding contextual prefixes.

### 2.4 Recommendation for one_brain

**Phase 1 (immediate):** Keep approximately 400-word / 512-token chunks with recursive splitting. Add 15% overlap (approximately 75 tokens). Respect heading boundaries from the Docling/Marker structured output.

**Phase 2 (high ROI):** Implement Anthropic's contextual retrieval. For each chunk, call Claude (Haiku is sufficient) with the full document + chunk, asking it to generate a 50-100 token context summary. Prepend this to the chunk before embedding. Use prompt caching to reduce cost by ~90%.

**Phase 3 (optional, for long documents):** Implement RAPTOR-style hierarchical summaries for documents longer than 20 pages. Store summary nodes at multiple abstraction levels in the vector store.

---

## 3. Embedding Strategy

### 3.1 Comparative Analysis

| Approach | Retrieval Improvement | Indexing Cost | Query Latency | Complexity |
|----------|---------------------|---------------|---------------|------------|
| **Raw text embedding** (current) | Baseline | Low | Low | Low |
| **Contextual embeddings** (Anthropic) | -49% failure rate | +$1.02/M tokens (LLM) | Same | Medium |
| **HyDE** | +42pp precision (some datasets) | Same | +25-60% latency | Medium |
| **ColBERT / late interaction** | Strong on complex queries | Higher storage (multi-vector) | Higher | High |
| **Multi-vector (Matryoshka)** | Flexible dim tradeoff | Same | Depends on dim | Low |

### 3.2 Key Research Findings

**Contextual embeddings remain the best ROI improvement.** Anthropic's method works across all embedding models tested, with Voyage and Gemini embeddings being particularly effective [Anthropic, 2024]. The key insight: the context is prepended to the chunk at indexing time, so query latency is unaffected.

**HyDE is not recommended as a default.** HyDE generates a hypothetical answer document for each query, then embeds that instead of the raw query. This adds 25-60% latency and introduces hallucination risk [Milvus, 2025]. It is effective for exploratory/under-specified queries but harmful for fact-bound domains like code and technical documentation. Use only as a query-time fallback when initial retrieval confidence is low.

**ColBERT late interaction is the research frontier.** ColBERTv2 stores per-token embeddings and computes MaxSim between query and document tokens at retrieval time. Newer variants like ColBERT-Att (March 2026, arxiv:2603.25248) combine late interaction with attention mechanisms. However, this requires significantly more storage (one vector per token vs. one per chunk) and is harder to integrate with pgvector.

**Embedding model comparison (MTEB March 2026):**
- Voyage-4 Large: Best overall, outperforms text-embedding-3-large by 14% on NDCG@10
- Cohere embed-v4: 65.2 MTEB, 128K context window, native multimodal
- text-embedding-3-small: Solid baseline, cost-effective at scale
- text-embedding-3-large: Better accuracy than -small, same API

### 3.3 Recommendation for one_brain

**Immediate:** Implement contextual embeddings. Before calling `embedText()` in your existing `packages/embeddings/src/index.ts`, prepend the context summary to each chunk. This is a change to the `upsertVectorRecord` call in `writes.ts`, not to the embedding model itself.

**When to upgrade embedding model:** text-embedding-3-small is adequate for your current stage. When you need better accuracy, the upgrade path is:
1. text-embedding-3-large (1536 or 3072 dim) -- same API, drop-in replacement
2. Voyage-4 Large -- best MTEB scores, requires API key change
3. Cohere embed-v4 -- best if you also need multimodal embedding

---

## 4. Hybrid Retrieval

### 4.1 Current State of the Art

Your system already implements BM25 + vector similarity. The research is unanimous: **add a reranker as the next step.**

| Retrieval Stack | Accuracy (relative) | Latency | Complexity |
|----------------|---------------------|---------|------------|
| Vector only | Baseline | Low | Low |
| BM25 + Vector (RRF) | +15-25% vs vector only | Low | Medium |
| **BM25 + Vector + Reranker** | **+33-40% vs vector only** | +100-400ms | Medium |
| BM25 + Vector + Reranker + RAPTOR | +50%+ for multi-hop | +500ms+ | High |
| Graph RAG (entity-aware) | Significant for entity queries | Varies | High |

### 4.2 Reranker Options

**API-based:**
- **Cohere Rerank 4 Pro:** 1627 ELO (top worldwide), +170 ELO over v3.5, +400 ELO on business/finance. 32K context window. ~100-400ms latency. Cost scales per query.
- **Jina Reranker:** Strong alternative, competitive pricing.

**Self-hosted:**
- **bge-reranker-v2-m3:** Open-source cross-encoder. Good accuracy, runs on CPU/GPU. No per-query API cost.
- **FlashRank:** Lightweight, fast, open-source. Good for latency-sensitive applications.
- **ColBERT reranking:** Multi-vector approach. Better for complex queries but higher storage.

### 4.3 PostgreSQL-Native BM25

Your current system likely uses PostgreSQL `tsvector`/`tsquery` for BM25. Two extensions improve this significantly:

1. **pg_textsearch (Timescale):** Open-source extension bringing production-grade BM25 ranking directly into Postgres. Designed specifically for hybrid search alongside pgvector. Modern BM25 ranking without Elasticsearch.

2. **ParadeDB pg_search:** Production-ready BM25 in Postgres using Tantivy (Rust-based). Described as the easiest approach for BM25 in Postgres. Supports RRF fusion with pgvector natively.

3. **VectorChord-BM25:** Another option for BM25+vector hybrid search in PostgreSQL.

### 4.4 Graph RAG Assessment

Graph RAG adds entity-aware retrieval by extracting entities and relationships from documents and querying a knowledge graph alongside vector search. For your use case (AI coding agents retrieving project context), graph traversal is already part of your architecture (based on your Phase 3 graph spec). The evidence suggests graph-like behavior can be achieved without a separate graph database by using entity-aware retrieval on top of your existing PostgreSQL schema [NetApp, 2025].

### 4.5 Recommendation for one_brain

**Phase 1:** Add a reranker stage. Start with Cohere Rerank 4 Pro (API-based, easiest to integrate). Retrieve top-20 from BM25+vector, rerank to top-5, send to LLM. Expected: +33-40% accuracy for +100-400ms latency.

**Phase 2:** Evaluate pg_textsearch or ParadeDB pg_search to replace native `tsvector` with proper BM25 scoring. This improves the quality of your keyword retrieval component.

**Phase 3:** If query-time latency budget allows, implement ColBERT-style reranking for complex multi-hop queries.

---

## 5. Multimodal (PDFs with Diagrams/Screenshots)

### 5.1 Three Architectural Approaches

| Approach | Accuracy on Visual Content | Cost | Complexity | Node.js Feasibility |
|----------|---------------------------|------|------------|-------------------|
| **OCR + text embedding** | Low (loses visual context) | Low | Low | Easy |
| **Vision LLM description + text embedding** | High (95% on charts) | Moderate | Medium | Easy (API call) |
| **Multimodal embeddings (CLIP, Voyage, Cohere)** | Medium-High | Moderate | Medium | Moderate |
| **ColPali (page-as-image)** | Highest for visual docs | High (storage) | High | Difficult |

### 5.2 Key Research Findings

**Vision LLM description is the best practical approach.** Morphik's "multi-vector cocktail" approach achieves 95% accuracy on chart-related queries vs 60-70% for text-only systems [Morphik, 2025]. The approach: extract images from PDFs, send to a vision LLM (Claude, GPT-4o) for description, embed the description as a text chunk alongside the surrounding text context.

**Multimodal embeddings are maturing fast:**
- **voyage-multimodal-3:** Outperforms CLIP, Amazon Titan, Cohere v3 by 41-45% on table/figure retrieval [Voyage AI, 2024]. 32K token limit. Can embed interleaved text+images.
- **Cohere Embed v4:** Only major commercial model handling both text and images natively in the same vector space. 128K token context window. Supports Matryoshka embeddings (256-1536 dim).

**ColPali is the research frontier.** Published at ICLR 2025, ColPali treats entire PDF pages as images using PaliGemma VLM with late interaction retrieval. It outperforms text-based retrieval on visually complex documents (infographics, tables, figures). However, it requires storing per-patch vectors for every page, which is storage-intensive and hard to integrate with pgvector.

### 5.3 Recommendation for one_brain

**Phase 1 (pragmatic):** During document extraction with Docling, detect images/diagrams. For each image:
1. Send to Claude (or GPT-4o) vision API with the prompt: "Describe this diagram/chart in detail for a software engineer who cannot see it."
2. Store the description as a text chunk with metadata `{ type: "image_description", pageNumber: N }`.
3. Embed the description with your standard text embedding pipeline.

**Phase 2 (unified multimodal):** When you upgrade your embedding model, consider Cohere Embed v4 which natively handles interleaved text+images in a single embedding call. This eliminates the vision-LLM-description step for images that are inline with text.

**Not recommended yet:** ColPali for production. The storage requirements (per-patch vectors per page) and lack of pgvector-native support make it impractical for your current architecture.

---

## 6. Production Libraries for Node.js/TypeScript

### 6.1 Recommended Stack

| Component | Library | npm Package | Maintained? | Notes |
|-----------|---------|-------------|-------------|-------|
| **PDF text (simple)** | unpdf | `unpdf` | Yes (UnJS) | Modern replacement for pdf-parse. Uses pdfjs-dist v4 internally. |
| **PDF text (native, fast)** | pdfjs-dist | `pdfjs-dist` | Yes (Mozilla) | 2M weekly downloads. Granular per-glyph control. |
| **PDF structured (best quality)** | Docling | HTTP API | Yes (IBM) | Deploy via Docker. REST at `POST /v1/convert/source`. |
| **PDF structured (alternative)** | Marker | HTTP API | Yes (DataLab) | Deploy via Docker. `marker-api` available on GitHub. |
| **DOCX to HTML** | mammoth.js | `mammoth` | Yes | Preserves headings, tables, lists. Pure JS. |
| **HTML to Markdown** | turndown | `turndown` | Yes | Chain with mammoth for DOCX->Markdown. |
| **Office files (broad)** | officeParser | `officeparser` | Yes | DOCX, PPTX, XLSX, ODP, PDF. Returns AST with metadata. |
| **Chunking** | Custom or langchain | `langchain` / custom | - | Recursive character splitter. See below. |
| **Embeddings** | OpenAI SDK | `openai` | Yes | Already in your stack for text-embedding-3-small. |
| **Reranking** | Cohere SDK | `cohere-ai` | Yes | `client.rerank()` for reranking stage. |
| **BM25 in Postgres** | pg_textsearch | Postgres extension | Yes (Timescale) | Or ParadeDB pg_search. Native SQL. |

### 6.2 Self-Hosted vs API-Based Tradeoffs

| Component | Self-Hosted | API-Based | Recommendation |
|-----------|------------|-----------|----------------|
| **Document extraction** | Docling Docker (~2GB image, needs GPU for OCR) | LlamaParse ($300/100K docs/month) | Self-host Docling -- one-time setup, no per-doc cost |
| **Embeddings** | sentence-transformers (GPU required) | OpenAI text-embedding-3-small ($0.02/M tokens) | API-based -- cost is trivial, no GPU needed |
| **Reranking** | bge-reranker-v2-m3 (GPU recommended) | Cohere Rerank ($1/1K queries) | API initially, migrate to self-hosted at scale |
| **Vision descriptions** | Ollama + LLaVA (GPU required) | Claude/GPT-4o vision API | API-based unless you have GPU infrastructure |

### 6.3 Minimal Implementation for one_brain

Based on your current codebase (`packages/embeddings`, `services/ingest-service`), the integration points are:

1. **New package:** `packages/doc-extraction` -- wraps Docling REST API + unpdf fallback + mammoth.js for DOCX.
2. **Modify `ingest-service/src/writes.ts`:** Add a `upsertDocument()` function that:
   - Calls doc-extraction to get structured markdown
   - Chunks the markdown (recursive splitter, 512 tokens, 15% overlap)
   - Generates contextual prefix per chunk via Claude Haiku
   - Calls `embedText()` and `upsertVectorRecord()` per chunk
3. **New retrieval stage:** In `memory-core`, add a rerank step between retrieval and response.

---

## 7. Recommended Implementation Roadmap

### Phase 1: Document Extraction (1-2 weeks)
- Deploy Docling via Docker Compose alongside your existing services
- Add `unpdf` + `mammoth` + `turndown` as npm dependencies
- Create `packages/doc-extraction` with format detection and routing
- Store raw extracted markdown + metadata in your existing artifact storage

### Phase 2: Contextual Chunking (1 week)
- Implement recursive character splitter respecting heading boundaries
- Target: 512 tokens, 15% overlap, heading-aware splits
- Add contextual prefix generation via Claude Haiku with prompt caching
- Prepend context to chunk text before embedding

### Phase 3: Reranker (3-5 days)
- Add Cohere SDK (`cohere-ai` npm package)
- Insert rerank stage in `memory-core` retrieval pipeline
- Retrieve top-20, rerank to top-5
- A/B test with existing retrieval to measure improvement

### Phase 4: Multimodal (1-2 weeks)
- Detect images during Docling extraction
- Send to Claude vision API for descriptions
- Store image descriptions as text chunks with image metadata
- Add image preview URLs to retrieval results

### Phase 5: BM25 Upgrade (1 week)
- Evaluate pg_textsearch vs ParadeDB pg_search
- Replace `tsvector` ranking with proper BM25 scoring
- Implement RRF fusion between BM25 and vector results

---

## 8. What to Avoid

1. **Do not adopt ColPali/ColBERT for indexing yet.** Storage requirements (per-token vectors) are impractical with pgvector at multi-tenant scale. Revisit when pgvector supports sparse vectors natively.

2. **Do not use HyDE as a default query strategy.** The 25-60% latency increase and hallucination risk outweigh benefits for your use case (coding agents need factual retrieval). Consider HyDE only as a fallback for low-confidence queries.

3. **Do not use Apache Tika.** The Java dependency, poor structure preservation, and operational complexity are not justified when Docling exists.

4. **Do not over-invest in semantic chunking.** NAACL 2025 peer-reviewed evidence shows fixed/recursive chunking outperforms semantic chunking in practice. Contextual retrieval gives you the benefits of semantic awareness without the fragmentation problem.

5. **Do not use pdf-parse.** It is unmaintained. Use `unpdf` as its modern replacement.

---

## Bibliography

### Document Extraction
- [Procycons, 2025] "PDF Data Extraction Benchmark 2025: Comparing Docling, Unstructured, and LlamaParse." https://procycons.com/en/blogs/pdf-data-extraction-benchmark/
- [Applied AI, 2025] "The State of PDF Parsing: What 800+ Documents and 7 Frontier LLMs Taught Us." https://www.applied-ai.com/briefings/pdf-parsing-benchmark/
- [TheMenuonLab, 2026] "Best Open-Source PDF-to-Markdown Tools in 2026: Marker vs Docling vs MinerU vs pdf-craft vs PyMuPDF4LLM." https://themenonlab.blog/blog/best-open-source-pdf-to-markdown-tools-2026
- [Jimmy Song, 2026] "Best Open Source PDF to Markdown Tools (2026): Marker vs MinerU vs MarkItDown." https://jimmysong.io/blog/pdf-to-markdown-open-source-deep-dive/
- [Paruchuri, 2025] "Marker accuracy and speed improvements." https://x.com/VikParuchuri/status/1892275032916713814
- [Docling GitHub] https://github.com/docling-project/docling (37K+ stars)
- [Docling Serve] https://github.com/docling-project/docling-serve
- [OmniDocBench, 2024] "Benchmarking Diverse PDF Document Parsing." https://arxiv.org/html/2412.07626v1
- [Strapi, 2025] "7 PDF Parsing Libraries for Extracting Data in Node.js." https://strapi.io/blog/7-best-javascript-pdf-parsing-libraries-nodejs-2025
- [unpdf] https://github.com/unjs/unpdf

### Chunking
- [Vectara, NAACL 2025] Fixed-size chunking vs semantic chunking peer-reviewed study.
- [Vecta, 2026] Benchmark: recursive 512-token splitting at 69% end-to-end accuracy.
- [arxiv:2504.19754] "Reconstructing Context: Evaluating Advanced Chunking Strategies for RAG." https://arxiv.org/abs/2504.19754
- [Firecrawl, 2026] "Best Chunking Strategies for RAG in 2026." https://www.firecrawl.dev/blog/best-chunking-strategies-rag
- [PremAI, 2026] "RAG Chunking Strategies: The 2026 Benchmark Guide." https://blog.premai.io/rag-chunking-strategies-the-2026-benchmark-guide/
- [LangCopilot, 2025] "Document Chunking for RAG: 9 Strategies Tested." https://langcopilot.com/posts/2025-10-11-document-chunking-for-rag-practical-guide
- [PMC, 2025] "Comparative Evaluation of Advanced Chunking for RAG in LLMs for Clinical Decision Support." https://pmc.ncbi.nlm.nih.gov/articles/PMC12649634/

### Contextual Retrieval & Embedding
- [Anthropic, 2024] "Contextual Retrieval." https://www.anthropic.com/news/contextual-retrieval
- [DataCamp, 2024] "Anthropic's Contextual Retrieval: A Guide With Implementation." https://www.datacamp.com/tutorial/contextual-retrieval-anthropic
- [Milvus, 2025] "What is HyDE and when should I use it?" https://milvus.io/ai-quick-reference/what-is-hyde-hypothetical-document-embeddings-and-when-should-i-use-it
- [MTEB Leaderboard, 2026] "Embedding Model Leaderboard: MTEB Rankings March 2026." https://awesomeagents.ai/leaderboards/embedding-model-leaderboard-mteb-march-2026/
- [Voyage AI, 2024] "voyage-multimodal-3." https://blog.voyageai.com/2024/11/12/voyage-multimodal-3/
- [Cohere, 2025] "Introducing Embed 4." https://cohere.com/blog/embed-4
- [PremAI, 2026] "Best Embedding Models for RAG 2026." https://blog.premai.io/best-embedding-models-for-rag-2026-ranked-by-mteb-score-cost-and-self-hosting/

### Retrieval & Reranking
- [Superlinked, 2025] "Optimizing RAG with Hybrid Search & Reranking." https://superlinked.com/vectorhub/articles/optimizing-rag-with-hybrid-search-reranking
- [Aboullaite, 2026] "Building RAG: Hybrid Search, Reranking & Production Hardening." https://aboullaite.me/rag-revisited-2026/
- [BSWEN, 2026] "Hybrid Search vs Reranker in RAG: Which Should You Use First?" https://docs.bswen.com/blog/2026-02-25-hybrid-search-vs-reranker/
- [Agentset, 2026] "Best Reranker for RAG: We tested the top models." https://agentset.ai/blog/best-reranker
- [Ailog, 2025] "Cross-Encoder Reranking Improves RAG Accuracy by 40%." https://app.ailog.fr/en/blog/news/reranking-cross-encoders-study
- [Cohere Rerank] https://cohere.com/rerank
- [ParadeDB] "Hybrid Search in PostgreSQL: The Missing Manual." https://www.paradedb.com/blog/hybrid-search-in-postgresql-the-missing-manual
- [Timescale, 2026] "From ts_rank to BM25: Introducing pg_textsearch." https://www.tigerdata.com/blog/introducing-pg_textsearch-true-bm25-ranking-hybrid-retrieval-postgres
- [VectorChord] "Hybrid search with Postgres Native BM25." https://blog.vectorchord.ai/hybrid-search-with-postgres-native-bm25-and-vectorchord

### RAPTOR
- [RAPTOR, ICLR 2024] "Recursive Abstractive Processing for Tree-Organized Retrieval." https://arxiv.org/abs/2401.18059

### ColPali / Late Interaction
- [ColPali, ICLR 2025] "Efficient Document Retrieval with Vision Language Models." https://arxiv.org/pdf/2407.01449
- [Weaviate, 2025] "An Overview of Late Interaction Retrieval Models." https://weaviate.io/blog/late-interaction-overview
- [ECIR 2026 Workshop] "LIR: The First Workshop on Late Interaction and Multi Vector Retrieval." https://arxiv.org/html/2511.00444
- [ColBERT-Att, 2026] https://arxiv.org/abs/2603.25248

### Multimodal RAG
- [Morphik, 2025] "Guide to Open-Source RAG Frameworks for Developers." https://www.morphik.ai/blog/guide-to-oss-rag-frameworks-for-developers
- [NVIDIA, 2025] "An Easy Introduction to Multimodal RAG." https://developer.nvidia.com/blog/an-easy-introduction-to-multimodal-retrieval-augmented-generation/
- [KX Systems, 2025] "Guide to Multimodal RAG for Images and Text." https://medium.com/kx-systems/guide-to-multimodal-rag-for-images-and-text-10dab36e3117

---

## Limitations and Gaps

1. **Benchmark comparability:** Different studies use different evaluation datasets and metrics. The accuracy numbers cited are not directly comparable across studies. Always benchmark on your own data.

2. **Node.js ecosystem gap:** Most cutting-edge document extraction tools (Docling, Marker, MinerU) are Python-native. Node.js integration requires either REST API wrappers or Python sidecar processes. This is a persistent limitation of the JS/TS ecosystem for ML workloads.

3. **ColPali/ColBERT storage costs:** No study quantifies the exact storage overhead for multi-tenant scenarios with pgvector. This needs empirical testing before adoption.

4. **Contextual retrieval at scale:** Anthropic's paper tested on relatively small corpora. The cost and latency characteristics at 100K+ documents with continuous updates have not been independently validated.

5. **Reranker latency under load:** The 100-400ms reranker latency is reported under ideal conditions. Production latency with concurrent multi-tenant queries needs load testing.
