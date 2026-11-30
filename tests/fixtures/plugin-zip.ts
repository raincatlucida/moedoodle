import { crc32, deflateRawSync } from 'node:zlib'

export type ZipEntry = [name: string, bytes: Buffer, compress?: boolean]

// 由 Node 标准库生成测试包，避免测试依赖被测 ZIP 解包器生成测试输入。
export function zip(entries: ZipEntry[]): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [path, bytes, compress] of entries) {
    const name = Buffer.from(path)
    const payload = compress ? deflateRawSync(bytes) : bytes
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(compress ? 8 : 0, 8)
    header.writeUInt32LE(crc32(bytes), 14)
    header.writeUInt32LE(payload.length, 18)
    header.writeUInt32LE(bytes.length, 22)
    header.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4, 28)
    entry.writeUInt32LE(offset, 42)
    local.push(header, name, payload)
    central.push(entry, name)
    offset += header.length + name.length + payload.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.reduce((size, piece) => size + piece.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}
