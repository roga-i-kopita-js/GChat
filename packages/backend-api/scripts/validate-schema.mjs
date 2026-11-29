export function validateSchema(schema) {
  const ids = new Set();
  const methods = new Set(['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace']);
  const operations = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') {
      return;
    }

    if (value.$ref) {
      if (!value.$ref.startsWith('#/')) {
        throw new Error(`Only local refs are supported: ${value.$ref}`);
      }

      const target = value.$ref
        .slice(2)
        .split('/')
        .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], schema);

      if (target === undefined) {
        throw new Error(`Unresolved ref: ${value.$ref}`);
      }
    }

    for (const child of Object.values(value)) {
      visit(child);
    }
  };

  visit(schema);

  for (const [path, item] of Object.entries(schema.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      if (!methods.has(method)) {
        continue;
      }

      const id = operation.operationId;

      if (!/^[a-z][a-zA-Z0-9]*$/.test(id ?? '') || ids.has(id)) {
        throw new Error(`Missing, invalid or duplicate operationId: ${method} ${path}`);
      }

      if (['constructor', 'request', 'transport'].includes(id)) {
        throw new Error(`Reserved operationId: ${id}`);
      }

      ids.add(id);
      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])];

      if (
        parameters.some(
          (p) =>
            p.$ref ||
            !p.schema ||
            !['path', 'query', 'header'].includes(p.in) ||
            (p.style && p.style !== (p.in === 'query' ? 'form' : 'simple')) ||
            !['string', 'number', 'integer', 'boolean', 'array'].includes(p.schema.type) ||
            (p.schema.type === 'array' &&
              (p.in !== 'query' ||
                !['string', 'number', 'integer', 'boolean'].includes(p.schema.items?.type))),
        )
      ) {
        throw new Error(`Unsupported or incomplete parameters: ${id}`);
      }

      for (const name of path.matchAll(/\{([^}]+)\}/g)) {
        if (!parameters.some((p) => p.in === 'path' && p.name === name[1] && p.required)) {
          throw new Error(`Missing path parameter: ${id}/${name[1]}`);
        }
      }

      const requireJson = (content) => {
        if (!content?.['application/json']?.schema) {
          throw new Error(`Missing JSON schema: ${id}`);
        }
      };

      let multipart;

      if (operation.requestBody) {
        const content = operation.requestBody.content;

        requireJson(content);

        if (
          Object.keys(content).some(
            (type) => !['application/json', 'multipart/form-data'].includes(type),
          )
        ) {
          throw new Error(`Unsupported request media: ${id}`);
        }

        if (content['multipart/form-data']) {
          const form = content['multipart/form-data'];
          const properties = form.schema?.properties;

          if (
            form.schema?.type !== 'object' ||
            !properties ||
            Object.keys(properties).length === 0
          ) {
            throw new Error(`Unsupported multipart schema: ${id}`);
          }

          multipart = {};

          for (const [name, property] of Object.entries(properties)) {
            if (
              form.encoding?.[name]?.contentType === 'application/json' &&
              property.$ref?.startsWith('#/components/schemas/')
            ) {
              multipart[name] = { kind: 'json', type: property.$ref.split('/').at(-1) };
            } else if (
              property.type === 'array' &&
              property.items?.type === 'string' &&
              property.items?.format === 'binary'
            ) {
              multipart[name] = { kind: 'files' };
            } else {
              throw new Error(`Unsupported multipart field: ${id}/${name}`);
            }
          }
        }
      }

      const success = Object.entries(operation.responses ?? {}).filter(([status]) =>
        /^2\d\d$/.test(status),
      );

      if (!success.length) {
        throw new Error(`Missing successful response: ${id}`);
      }

      const responseKinds = new Set();

      for (const [, response] of success) {
        if (response.content) {
          if (
            Object.entries(response.content).every(
              ([type, value]) =>
                ['application/octet-stream', 'image/webp', 'audio/mpeg', 'video/mp4'].includes(
                  type,
                ) &&
                value.schema?.type === 'string' &&
                value.schema?.format === 'binary',
            ) &&
            Object.keys(response.content).length > 0
          ) {
            responseKinds.add('binary');
          } else {
            requireJson(response.content);
            responseKinds.add('json');
          }
        }
      }

      if (responseKinds.size > 1) {
        throw new Error(`Mixed successful response media: ${id}`);
      }

      const security = operation.security ?? schema.security ?? [];

      if (
        security.some((s) =>
          Object.keys(s).some(
            (name) => schema.components?.securitySchemes?.[name]?.scheme !== 'bearer',
          ),
        )
      ) {
        throw new Error(`Unsupported security: ${id}`);
      }

      operations.push({
        path,
        method,
        operation,
        parameters,
        multipart,
        binary: responseKinds.has('binary'),
        protected: security.length > 0 && !security.some((s) => Object.keys(s).length === 0),
      });
    }
  }

  if (!operations.length) {
    throw new Error('No HTTP operations');
  }

  return operations;
}
