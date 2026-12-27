export const providerFactories = {
  test: () => ({
    scheme: 'test', async list() { return []; },
    async create() { throw new Error('provisioning failed'); },
  }),
};
export const catalog = [];
