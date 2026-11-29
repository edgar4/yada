declare const Bun: {
  build(options: object): Promise<{ success: boolean; logs: unknown[] }>;
};
