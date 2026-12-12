export interface ObjectChange {
  sequence: number
  id: string
  object: { parent: string; name: string; kind: 'file' | 'folder' } | null
}

export interface ObjectChangeCursor {
  after: number
  through: number | null
}

export interface ObjectChangeRepo {
  checkpoint(orgId: string): Promise<number>
  list(
    orgId: string,
    cursor: ObjectChangeCursor,
    pageSize: number,
  ): Promise<{ items: ObjectChange[]; next: ObjectChangeCursor } | null>
  purgeBefore(cutoff: Date): Promise<void>
}
