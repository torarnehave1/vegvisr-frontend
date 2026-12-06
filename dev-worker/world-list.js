// The rows of /getknowgraphs?world=<domain>: one World's own graphs, in the row shape of
// /getknowgraphsummaries (id, title, nodeCount, portfolioImagePath, metadata{…}), so a component
// written for summaries — graph-portfolio — reads it as is.
//
// Its own module since 2026-12-06 so the shape has a test (test/world-list.test.mjs). That day
// graph-portfolio's data-categories showed nothing on a World page: this list did not carry
// metadata.category, and nothing but a person looking at the page could notice. A field the
// component reads from a summaries row must be in WORLD_LIST_METADATA_FIELDS and in the row.

import { headerImageOf } from './graph-service.js'

const J = `CASE WHEN json_valid(data) THEN data ELSE '{}' END`

/** What graph-portfolio reads from a row's metadata. The test holds the row to this list. */
export const WORLD_LIST_METADATA_FIELDS = ['title', 'description', 'metaArea', 'category', 'publicationState', 'version', 'updatedAt']

/** The query, run against a World's store (it has no parameters). */
export function worldListQuery() {
  return `SELECT id, title, created_date, updated_at,
                 json_extract(${J}, '$.metadata.title') AS m_title,
                 json_extract(${J}, '$.metadata.description') AS m_description,
                 json_extract(${J}, '$.metadata.publicationState') AS publication_state,
                 json_extract(${J}, '$.metadata.metaArea') AS meta_area,
                 json_extract(${J}, '$.metadata.category') AS m_category,
                 json_extract(${J}, '$.metadata.version') AS m_version,
                 COALESCE(json_array_length(json_extract(${J}, '$.nodes')), 0) AS node_count,
                 (SELECT json_extract(value, '$.path') FROM json_each(COALESCE(json_extract(${J}, '$.nodes'), '[]'))
                   WHERE json_extract(value, '$.type') = 'portfolio-image' LIMIT 1) AS portfolio_image_path,
                 (SELECT substr(i, instr(i, '![Header'), 900)
                   FROM (SELECT json_extract(value, '$.info') AS i FROM json_each(COALESCE(json_extract(${J}, '$.nodes'), '[]')))
                   WHERE instr(i, '![Header') > 0 LIMIT 1) AS header_md
          FROM knowledge_graphs ORDER BY COALESCE(updated_at, created_date) DESC`
}

/** One database row -> the row the endpoint returns. */
export function worldListRow(r, world) {
  return {
    id: r.id,
    title: r.m_title || r.title,
    createdAt: r.created_date || null,
    updatedAt: r.updated_at || r.created_date || null,
    nodeCount: Number(r.node_count || 0),
    // Card image: the portfolio-image node, else the header image (architect 2026-12-05).
    portfolioImagePath: r.portfolio_image_path || headerImageOf(r.header_md) || null,
    publicationState: r.publication_state || 'private',
    metaArea: r.meta_area || '',
    world,
    metadata: {
      title: r.m_title || r.title,
      description: r.m_description || '',
      metaArea: r.meta_area || '',
      // The graph's own categories ("#Fred #Speilbilder"): graph-portfolio's data-categories.
      category: r.m_category || '',
      publicationState: r.publication_state || 'private',
      version: Number(r.m_version || 1),
      updatedAt: r.updated_at || r.created_date || null,
    },
  }
}
