export class RedactionSecrets<T> {
  private value: T | undefined;
  private loading: Promise<T> | undefined;
  private version = 0;

  constructor(private readonly read: () => Promise<T>) {}

  invalidate() {
    this.version++;
    this.value = undefined;
    this.loading = undefined;
  }

  async current(): Promise<T> {
    const cached = this.value;

    if (cached !== undefined) return cached;

    const running = this.loading;

    if (running !== undefined) return running;

    const version = this.version;

    const loading = this.read().then((value) => {
      if (this.version === version) this.value = value;

      return value;
    });

    this.loading = loading;

    try {
      return await loading;
    } finally {
      if (this.loading === loading) this.loading = undefined;
    }
  }
}
