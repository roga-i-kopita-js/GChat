import type { INestApplication } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import type { OpenAPIObject, OperationObject } from '@nestjs/swagger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

function isOperation(value: unknown): value is OperationObject {
  return (
    !!value &&
    typeof value === 'object' &&
    'operationId' in value &&
    typeof value.operationId === 'string'
  );
}

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const ids = new Set<string>();
  const explicitBodies = new Map<string, NonNullable<OperationObject['requestBody']>>();
  const scanner = new MetadataScanner();

  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      if (!metatype) {
        continue;
      }

      for (const name of scanner.getAllMethodNames(metatype.prototype)) {
        const method = metatype.prototype[name];

        if (!Reflect.hasMetadata(METHOD_METADATA, method)) {
          continue;
        }

        const operation: Partial<OperationObject> =
          Reflect.getMetadata('swagger/apiOperation', method) ?? {};
        const id = operation.operationId;

        if (!id || !/^[a-z][a-zA-Z0-9]*$/.test(id) || ids.has(id)) {
          throw new Error(`Missing, invalid or duplicate operationId: ${metatype.name}.${name}`);
        }

        ids.add(id);

        if (operation.requestBody) {
          explicitBodies.set(id, operation.requestBody);
        }
      }
    }
  }

  const config = new DocumentBuilder()
    .setTitle('GChat API')
    .setDescription('GChat backend HTTP API. Generated from controllers and DTOs.')
    .setVersion('0.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);

  // Swagger's reflected @Body parameter replaces explicit multi-media request bodies.
  // Preserve controller-authored schemas after model discovery, for both export paths.
  for (const item of Object.values(document.paths)) {
    for (const operation of Object.values(item ?? {})) {
      if (isOperation(operation)) {
        const body = explicitBodies.get(operation.operationId ?? '');

        if (body) {
          operation.requestBody = body;
        }
      }
    }
  }

  return document;
}

export function setupSwagger(app: INestApplication): OpenAPIObject {
  const document = createOpenApiDocument(app);

  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: '/docs-json',
    raw: ['json'],
    customSiteTitle: 'GChat API',
    swaggerOptions: { persistAuthorization: false },
  });

  return document;
}
