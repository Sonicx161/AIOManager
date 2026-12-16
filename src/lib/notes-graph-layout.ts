// Force-directed layout step for the notes graph: exact all-pairs for small
// graphs, Barnes-Hut quadtree above the crossover, rebuilt in place each frame.

export interface LayoutNode {
  x: number
  y: number
  vx: number
  vy: number
}

export interface LayoutEdge {
  source: number
  target: number
}

export interface LayoutParams {
  repelStrength: number
  linkDistance: number
  centerGravity: number
  rotation: number
}

export interface ForceLayout {
  /** Advances one frame and returns the largest squared node speed. */
  step(nodes: LayoutNode[], edges: readonly LayoutEdge[], params: LayoutParams): number
}

const SPRING_K = 0.05
const DAMPING = 0.85
// Below this size the exact pass is both identical to the old behavior and
// faster than building a tree (measured crossover; see the wave J benchmark).
const EXACT_MAX = 500
const THETA = 1
const THETA_SQ = THETA * THETA
const MAX_DEPTH = 24
const MIN_HALF = 1e-6
const STACK_SIZE = 256

export function createForceLayout(): ForceLayout {
  let capacity = 0
  // Interleaved per cell: center of mass x, y, half width, mass. One cache
  // line per visit instead of four separate arrays.
  let cell = new Float64Array(0)
  let child = new Int32Array(0)
  let firstBody = new Int32Array(0)
  let nextBody = new Int32Array(0)
  let isLeaf = new Uint8Array(0)
  // Cell centers are only needed while the tree is built, so they live beside
  // the packed aggregates instead of inside the hot force loop.
  let centerX = new Float64Array(0)
  let centerY = new Float64Array(0)
  let cellCount = 0
  let activeNodes: LayoutNode[] = []
  const stack = new Int32Array(STACK_SIZE)

  function growCapacity(minCells: number) {
    let next = capacity || 16
    while (next < minCells) next *= 2
    if (next === capacity) return
    const nextCell = new Float64Array(next * 4)
    nextCell.set(cell)
    cell = nextCell
    const nextChild = new Int32Array(next * 4)
    nextChild.set(child)
    child = nextChild
    const nextFirst = new Int32Array(next)
    nextFirst.set(firstBody)
    firstBody = nextFirst
    const nextLeaf = new Uint8Array(next)
    nextLeaf.set(isLeaf)
    isLeaf = nextLeaf
    const nextCenterX = new Float64Array(next)
    nextCenterX.set(centerX)
    centerX = nextCenterX
    const nextCenterY = new Float64Array(next)
    nextCenterY.set(centerY)
    centerY = nextCenterY
    capacity = next
  }

  function growBodies(minBodies: number) {
    if (nextBody.length >= minBodies) return
    let next = nextBody.length || 16
    while (next < minBodies) next *= 2
    const nextNext = new Int32Array(next)
    nextNext.set(nextBody)
    nextBody = nextNext
  }

  function createCell(x: number, y: number, half: number): number {
    if (cellCount >= capacity) growCapacity(capacity * 2)
    const id = cellCount++
    const base = id * 4
    child[base] = -1
    child[base + 1] = -1
    child[base + 2] = -1
    child[base + 3] = -1
    firstBody[id] = -1
    isLeaf[id] = 1
    cell[base] = 0
    cell[base + 1] = 0
    cell[base + 2] = half
    cell[base + 3] = 0
    centerX[id] = x
    centerY[id] = y
    return id
  }

  function makeChild(parent: number, q: number): number {
    const half = cell[parent * 4 + 2] / 2
    const x = centerX[parent] + (q === 0 || q === 2 ? half : -half)
    const y = centerY[parent] + (q === 0 || q === 1 ? half : -half)
    const c = createCell(x, y, half)
    child[parent * 4 + q] = c
    return c
  }

  function place(body: number, x: number, y: number, node: number, depth: number, addAggregate: boolean) {
    if (addAggregate) {
      const base = node * 4
      cell[base] += x
      cell[base + 1] += y
      cell[base + 3] += 1
    }
    if (!isLeaf[node]) {
      const q = x >= centerX[node] ? (y >= centerY[node] ? 0 : 2) : (y >= centerY[node] ? 1 : 3)
      let c = child[node * 4 + q]
      if (c === -1) c = makeChild(node, q)
      place(body, x, y, c, depth + 1, true)
      return
    }
    if (firstBody[node] === -1) {
      firstBody[node] = body
      nextBody[body] = -1
      return
    }
    if (depth >= MAX_DEPTH || cell[node * 4 + 2] <= MIN_HALF) {
      nextBody[body] = firstBody[node]
      firstBody[node] = body
      return
    }
    // Split this leaf and hand its bucket down; aggregates already counted the
    // bucket at this cell, so children are seeded without touching ancestors.
    isLeaf[node] = 0
    let chain = firstBody[node]
    firstBody[node] = -1
    while (chain !== -1) {
      const b = chain
      chain = nextBody[b]
      const bx = activeNodes[b].x
      const by = activeNodes[b].y
      const q = bx >= centerX[node] ? (by >= centerY[node] ? 0 : 2) : (by >= centerY[node] ? 1 : 3)
      let c = child[node * 4 + q]
      if (c === -1) c = makeChild(node, q)
      place(b, bx, by, c, depth + 1, true)
    }
    const q = x >= centerX[node] ? (y >= centerY[node] ? 0 : 2) : (y >= centerY[node] ? 1 : 3)
    let c = child[node * 4 + q]
    if (c === -1) c = makeChild(node, q)
    place(body, x, y, c, depth + 1, true)
  }

  function build(nodes: LayoutNode[]) {
    cellCount = 0
    const n = nodes.length
    if (n === 0) return
    growBodies(n)
    activeNodes = nodes
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < n; i++) {
      const node = nodes[i]
      if (node.x < minX) minX = node.x
      if (node.y < minY) minY = node.y
      if (node.x > maxX) maxX = node.x
      if (node.y > maxY) maxY = node.y
    }
    const half = Math.max(maxX - minX, maxY - minY) / 2 + 1e-3
    createCell((minX + maxX) / 2, (minY + maxY) / 2, half)
    for (let i = 0; i < n; i++) place(i, nodes[i].x, nodes[i].y, 0, 0, true)
    // Summed coordinates become centers of mass.
    for (let c = 0; c < cellCount; c++) {
      const base = c * 4
      const mass = cell[base + 3]
      if (mass > 1) {
        cell[base] /= mass
        cell[base + 1] /= mass
      }
    }
  }

  function exactRepulsion(nodes: LayoutNode[], repel: number) {
    const n = nodes.length
    for (let i = 0; i < n; i++) {
      const n1 = nodes[i]
      for (let j = i + 1; j < n; j++) {
        const n2 = nodes[j]
        const dx = n2.x - n1.x
        const dy = n2.y - n1.y
        const distSq = dx * dx + dy * dy
        if (distSq > 0) {
          const dist = Math.sqrt(distSq)
          const force = repel / distSq
          const fx = (dx / dist) * force
          const fy = (dy / dist) * force
          n1.vx -= fx
          n1.vy -= fy
          n2.vx += fx
          n2.vy += fy
        }
      }
    }
  }

  function treeRepulsion(nodes: LayoutNode[], repel: number) {
    const n = nodes.length
    for (let i = 0; i < n; i++) {
      const node = nodes[i]
      const nx = node.x
      const ny = node.y
      let vx = node.vx
      let vy = node.vy
      let sp = 0
      stack[sp++] = 0
      while (sp > 0) {
        const c = stack[--sp]
        const base = c * 4
        const dx = cell[base] - nx
        const dy = cell[base + 1] - ny
        const d2 = dx * dx + dy * dy
        const half = cell[base + 2]
        const width = half * 2
        if (width * width < THETA_SQ * d2
          && (Math.abs(nx - centerX[c]) > half || Math.abs(ny - centerY[c]) > half)) {
          if (d2 > 0) {
            const f = (repel * cell[base + 3]) / (d2 * Math.sqrt(d2))
            vx -= dx * f
            vy -= dy * f
          }
        } else if (isLeaf[c]) {
          for (let b = firstBody[c]; b !== -1; b = nextBody[b]) {
            if (b === i) continue
            const ox = nodes[b].x - nx
            const oy = nodes[b].y - ny
            const o2 = ox * ox + oy * oy
            if (o2 > 0) {
              const f = repel / (o2 * Math.sqrt(o2))
              vx -= ox * f
              vy -= oy * f
            }
          }
        } else {
          const cb = c * 4
          const c0 = child[cb]
          const c1 = child[cb + 1]
          const c2 = child[cb + 2]
          const c3 = child[cb + 3]
          if (c0 !== -1) stack[sp++] = c0
          if (c1 !== -1) stack[sp++] = c1
          if (c2 !== -1) stack[sp++] = c2
          if (c3 !== -1) stack[sp++] = c3
        }
      }
      node.vx = vx
      node.vy = vy
    }
  }

  return {
    step(nodes, edges, params) {
      const { repelStrength, linkDistance, centerGravity, rotation } = params
      if (centerGravity > 0) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i]
          n.vx += -n.x * centerGravity
          n.vy += -n.y * centerGravity
          if (rotation !== 0) {
            const dist = Math.sqrt(n.x * n.x + n.y * n.y)
            if (dist > 0) {
              const force = rotation * 0.05
              n.vx += (-n.y / dist) * force
              n.vy += (n.x / dist) * force
            }
          }
        }
      }
      if (nodes.length <= EXACT_MAX) {
        exactRepulsion(nodes, repelStrength)
      } else {
        build(nodes)
        treeRepulsion(nodes, repelStrength)
      }
      for (let i = 0; i < edges.length; i++) {
        const link = edges[i]
        const source = nodes[link.source]
        const target = nodes[link.target]
        if (!source || !target) continue
        const dx = target.x - source.x
        const dy = target.y - source.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist > 0) {
          const force = (dist - linkDistance) * SPRING_K
          const fx = (dx / dist) * force
          const fy = (dy / dist) * force
          source.vx += fx
          source.vy += fy
          target.vx -= fx
          target.vy -= fy
        }
      }
      let energy = 0
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]
        n.vx *= DAMPING
        n.vy *= DAMPING
        n.x += n.vx
        n.y += n.vy
        const speedSq = n.vx * n.vx + n.vy * n.vy
        if (speedSq > energy) energy = speedSq
      }
      return energy
    },
  }
}
