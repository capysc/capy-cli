import '../../src/config/connectorRelease';
import { mock } from 'bun:test';
import { testData } from '../connectorTestData';

const services = testData<readonly unknown[]>('discovery.json');
mock.module('../../src/config/connectorRelease', () => ({ connectorRelease: { discovery: services } }));
export const fixtureServiceCount = services.length;
