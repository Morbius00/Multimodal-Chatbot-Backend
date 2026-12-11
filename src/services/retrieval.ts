import { KnowledgeChunk } from '../db/models';
import { embedDocuments, embedQuery, generateEmbedding } from './llm.google';
import { logger } from '../utils/logger';

export interface RetrievalResult {
  chunk: string;
  sourceId: string;
  title?: string;
  url?: string;
  score?: number;
  metadata?: any;
}

export interface RetrievalConfig {
  collections: string[];
  topK: number;
  minScore?: number;
}


const MAX_CHUNKS_PER_DOC = 600;
const MAX_SCAN = 2000;

const STOPWORDS = new Set(
  'the a an and or of to in on for with is are was were be been it this that these those at by from as about what which who how why when where do does did can could should would will you your me my i we our their there than then into out up not'.split(' ')
);

export function tokenize(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 2 && !STOPWORDS.has(t))
    )
  );
}

export function keywordScore(terms: string[], text: string): number {
  if (terms.length === 0) return 0;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const t of terms) if (lower.includes(t)) hits++;
  return hits / terms.length;
}

export function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

export class RetrievalService {
  /**
   * Search for relevant knowledge chunks using vector similarity
   */
  async search(
    query: string, 
    config: RetrievalConfig
  ): Promise<RetrievalResult[]> {
    try {
      logger.info({ 
        query: query.substring(0, 100) + '...', 
        config 
      }, 'Starting retrieval search');

      // Generate embedding for the query
      const queryEmbedding = await embedQuery(query);
      
      // Perform vector search using MongoDB aggregation pipeline
      // NOTE: $vectorSearch MUST be the first stage in the pipeline
      const pipeline = [
        // Vector search stage (Atlas Vector Search) - MUST be first
        {
          $vectorSearch: {
            index: 'vector_index',
            path: 'embedding',
            queryVector: queryEmbedding,
            numCandidates: Math.max(200, config.topK * 10), // Get more candidates for filtering
            limit: config.topK * 5, // Get more results to filter by collection
            filter: {
              collection: { $in: config.collections }
            }
          }
        },
        // Add similarity score
        {
          $addFields: {
            score: { $meta: 'vectorSearchScore' }
          }
        },
        // Filter by collection (in case filter in $vectorSearch doesn't work)
        {
          $match: {
            collection: { $in: config.collections }
          }
        },
        // Filter by minimum score if specified
        ...(config.minScore ? [{
          $match: {
            score: { $gte: config.minScore }
          }
        }] : []),
        // Limit to topK results after filtering
        {
          $limit: config.topK
        },
        // Project only needed fields
        {
          $project: {
            chunk: 1,
            collection: 1,
            docId: 1,
            title: 1,
            url: 1,
            score: 1,
            metadata: 1
          }
        }
      ];

      const results = await KnowledgeChunk.aggregate(pipeline);
      
      logger.info({ 
        resultsCount: results.length,
        collections: config.collections 
      }, 'Retrieval search completed');

      return results.map(result => ({
        chunk: result.chunk,
        sourceId: result.docId,
        title: result.title,
        url: result.url,
        score: result.score,
        metadata: result.metadata
      }));

    } catch (error) {
      logger.error({ error, query, config }, 'Retrieval search failed');
      throw error;
    }
  }

  /**
   * Add a knowledge chunk to the vector database
   */
  async addChunk(
    collection: string,
    docId: string,
    chunk: string,
    title?: string,
    url?: string,
    metadata?: any
  ): Promise<string> {
    try {
      // Generate embedding for the chunk
      const embedding = await generateEmbedding(chunk);
      
      // Create knowledge chunk document
      const knowledgeChunk = new KnowledgeChunk({
        collection,
        docId,
        title,
        url,
        chunk,
        embedding,
        metadata
      });

      await knowledgeChunk.save();
      
      logger.info({ 
        chunkId: knowledgeChunk._id,
        collection,
        docId,
        chunkLength: chunk.length 
      }, 'Knowledge chunk added');

      return knowledgeChunk._id.toString();

    } catch (error) {
      logger.error({ error, collection, docId }, 'Failed to add knowledge chunk');
      throw error;
    }
  }

  /**
   * Add multiple chunks in batch
   */
  async addChunks(
    chunks: Array<{
      collection: string;
      docId: string;
      chunk: string;
      title?: string;
      url?: string;
      metadata?: any;
    }>
  ): Promise<string[]> {
    try {
      logger.info({ count: chunks.length }, 'Adding knowledge chunks in batch');

      const chunkIds: string[] = [];
      
      // Process chunks in batches to avoid overwhelming the embedding API
      const batchSize = 10;
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        
        const promises = batch.map(async (chunkData) => {
          const embedding = await generateEmbedding(chunkData.chunk);
          return {
            collection: chunkData.collection,
            docId: chunkData.docId,
            title: chunkData.title,
            url: chunkData.url,
            chunk: chunkData.chunk,
            embedding,
            metadata: chunkData.metadata
          };
        });

        const processedChunks = await Promise.all(promises);
        const savedChunks = await KnowledgeChunk.insertMany(processedChunks);
        
        chunkIds.push(...savedChunks.map(chunk => chunk._id.toString()));
        
        logger.info({ 
          batch: Math.floor(i / batchSize) + 1,
          processed: Math.min(i + batchSize, chunks.length),
          total: chunks.length 
        }, 'Batch processed');
      }

      logger.info({ totalAdded: chunkIds.length }, 'All knowledge chunks added');
      return chunkIds;

    } catch (error) {
      logger.error({ error, chunkCount: chunks.length }, 'Failed to add knowledge chunks');
      throw error;
    }
  }


  /* ------------------------------------------------------------------ */
  /*  Per-user document RAG (works on any MongoDB, no Atlas index needed) */
  /* ------------------------------------------------------------------ */

  /**
   * Store a document's chunks immediately (so keyword search works right away),
   * then embed them in the background-friendly second phase. Safe to call
   * without awaiting; it never throws.
   */
  async indexDocument(input: {
    ownerId: string;
    docId: string;
    title: string;
    url?: string;
    conversationId?: string;
    chunks: string[];
    metadata?: Record<string, unknown>;
    /** The user's own API key for embeddings, if they set one */
    apiKey?: string;
  }): Promise<{ stored: number; embedded: number }> {
    const chunks = input.chunks.slice(0, MAX_CHUNKS_PER_DOC);
    if (chunks.length < input.chunks.length) {
      logger.warn({ docId: input.docId, total: input.chunks.length, kept: chunks.length }, 'Document truncated for indexing');
    }
    if (chunks.length === 0) return { stored: 0, embedded: 0 };

    let inserted: Array<{ _id: unknown }> = [];
    try {
      inserted = await KnowledgeChunk.insertMany(
        chunks.map((chunk, chunkIndex) => ({
          collection: input.conversationId ? `conversation_${input.conversationId}` : 'uploads',
          docId: input.docId,
          title: input.title,
          url: input.url,
          chunk,
          chunkIndex,
          ownerId: input.ownerId,
          conversationId: input.conversationId,
          embedding: [],
          metadata: input.metadata,
        }))
      );
    } catch (error) {
      logger.error({ error, docId: input.docId }, 'Failed to store document chunks');
      return { stored: 0, embedded: 0 };
    }

    // Embed in modest batches with backoff: the free tier limits tokens per minute.
    let embedded = 0;
    const BATCH = 40;
    for (let i = 0; i < chunks.length; i += BATCH) {
      const texts = chunks.slice(i, i + BATCH);
      const ids = inserted.slice(i, i + BATCH);
      let vectors: number[][] | undefined;
      for (let attempt = 0; attempt < 4 && !vectors; attempt++) {
        try {
          vectors = await embedDocuments(texts, input.apiKey);
        } catch (error) {
          const wait = 2000 * 2 ** attempt;
          logger.warn({ attempt, wait, message: (error as Error).message }, 'Embedding batch failed, backing off');
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      if (!vectors) {
        logger.error({ docId: input.docId }, 'Giving up embedding; document stays searchable by keywords');
        break;
      }
      await KnowledgeChunk.bulkWrite(
        ids.map((doc, j) => ({ updateOne: { filter: { _id: doc._id }, update: { $set: { embedding: vectors![j] } } } }))
      );
      embedded += texts.length;
    }
    logger.info({ docId: input.docId, stored: chunks.length, embedded }, 'Document indexed');
    return { stored: chunks.length, embedded };
  }

  /**
   * Hybrid search over everything this user has uploaded: cosine similarity on
   * embeddings blended with keyword overlap (keyword-only if embedding is unavailable).
   */
  async searchUserDocuments(
    ownerId: string,
    query: string,
    opts: { conversationId?: string; topK?: number; apiKey?: string } = {}
  ): Promise<RetrievalResult[]> {
    const topK = opts.topK ?? 5;
    const candidates = await KnowledgeChunk.find({ ownerId })
      .sort({ createdAt: -1 })
      .limit(MAX_SCAN)
      .select('chunk title url docId embedding conversationId chunkIndex')
      .lean();
    if (candidates.length === 0) return [];

    let queryVec: number[] | null = null;
    try {
      queryVec = await embedQuery(query, opts.apiKey);
    } catch (error) {
      logger.warn({ message: (error as Error).message }, 'Query embedding failed; using keyword search only');
    }

    const terms = tokenize(query);
    const scored = candidates.map((c: any) => {
      const kw = keywordScore(terms, c.chunk as string);
      const hasVec = queryVec && Array.isArray(c.embedding) && c.embedding.length === queryVec.length;
      let score = hasVec ? 0.8 * dot(queryVec!, c.embedding as number[]) + 0.2 * kw : kw;
      if (opts.conversationId && c.conversationId === opts.conversationId) score += 0.05;
      return { c, score };
    });
    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, topK).map(({ c, score }) => ({
      chunk: c.chunk as string,
      sourceId: String(c.docId),
      title: c.title as string | undefined,
      url: c.url as string | undefined,
      score: Number(score.toFixed(3)),
      metadata: { chunkIndex: c.chunkIndex },
    }));
  }

  /**
   * Delete chunks by document ID
   */
  async deleteChunksByDocId(docId: string): Promise<number> {
    try {
      const result = await KnowledgeChunk.deleteMany({ docId });
      
      logger.info({ 
        docId, 
        deletedCount: result.deletedCount 
      }, 'Chunks deleted by document ID');

      return result.deletedCount || 0;

    } catch (error) {
      logger.error({ error, docId }, 'Failed to delete chunks by document ID');
      throw error;
    }
  }

  /**
   * Get collection statistics
   */
  async getCollectionStats(collection: string): Promise<{
    totalChunks: number;
    totalDocuments: number;
    avgChunkLength: number;
  }> {
    try {
      const stats = await KnowledgeChunk.aggregate([
        { $match: { collection } },
        {
          $group: {
            _id: null,
            totalChunks: { $sum: 1 },
            totalDocuments: { $addToSet: '$docId' },
            avgChunkLength: { $avg: { $strLenCP: '$chunk' } }
          }
        },
        {
          $project: {
            totalChunks: 1,
            totalDocuments: { $size: '$totalDocuments' },
            avgChunkLength: { $round: ['$avgChunkLength', 2] }
          }
        }
      ]);

      return stats[0] || { totalChunks: 0, totalDocuments: 0, avgChunkLength: 0 };

    } catch (error) {
      logger.error({ error, collection }, 'Failed to get collection stats');
      throw error;
    }
  }
}

export const retrievalService = new RetrievalService();
